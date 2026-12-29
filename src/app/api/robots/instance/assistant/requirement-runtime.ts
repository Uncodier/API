import { supabaseAdmin } from '@/lib/database/supabase-client';
import { createSession, sessionRequestSchema } from '@/lib/harness/session';
import { createSessionStore } from '@/lib/harness/store';
import { executeRequirementAssistantWorkspace } from './requirement-workspace';
import { resolveRequirementEnvironment } from '@/lib/services/requirement-environment';
import { runCloudRequirementCycle } from './requirement-cloud';
import { openRequirementWorkspace, selectRequirementBranch } from '@/lib/harness/requirement-workspace-recovery';
import { assertRequirementRun, finishRequirementCycle } from '@/lib/harness/requirement-scheduler';
import { loadRequirementContext, formatRequirementContext, loadRequirementSnapshot, formatRequirementSnapshot } from '@/lib/harness/requirement-context';
import { createRequirementTools } from '@/lib/harness/requirement-tools';
import { buildRequirementProfile } from '@/lib/harness/requirement-profile';
import { createRequirementProvisioningTools } from '@/lib/harness/requirement-provisioning';
import { requirementCheckpointHook } from '@/lib/harness/requirement-checkpoint-hook';
import type { RequirementRun } from '@/lib/harness/requirement-types';
import type { HarnessSession } from '@/lib/harness/types';
import { assertToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import { writeRequirementInstanceLog } from './requirement-instance-log';
import { evaluateRequirementCycleBudget } from './requirement-budget';
import { recordCycleDiagnostic, requirementCycleFailure } from './requirement-cycle-failure';
import { admitAssistantRouting, withAssistantRouting } from './execution-routing';
import { getExecutionRouting } from '@/lib/services/ai/customer-routing';

function cycleNotice(status: string, reason: string): string {
  if (reason === 'assistant_execution_instance_access_denied') return 'Work paused. The objective owner needs execution access to the assigned instance. Check workspace and instance permissions before resuming.';
  if (status === 'waiting') return 'Work was interrupted. The assistant will try again automatically.';
  if (reason === 'cloud_runtime_stalled') return 'Work paused after several attempts without progress. Please review the latest results before resuming.';
  if (reason === 'assistant_protocol_failure') return 'Work paused: the assistant repeatedly returned an invalid action. Support should inspect the tool protocol before resuming; nothing was delivered.';
  if (reason === 'assistant_billing_unconfirmed') return 'Work paused: an inference charge is unconfirmed. Billing support must reconcile the existing charge before another attempt. Adding credits alone will not resolve this.';
  if (reason === 'assistant_execution_operation_budget_insufficient') return 'Work paused before a charge: the remaining requirement budget cannot cover this operation. Review the budget and any earlier effects before resuming.';
  if (reason === 'assistant_execution_tool_billing_unconfirmed') return 'Work paused: a tool debit is unconfirmed. Billing support must reconcile it before another attempt.';
  if (reason === 'requirement_budget_evaluation_unavailable') return 'Work paused: the requirement budget could not be verified. An operator must check billing availability before resuming.';
  if (reason === 'requirement_budget_configuration_invalid') return 'Work paused: the requirement budget is invalid. The owner must correct it before resuming.';
  if (reason === 'assistant_execution_context_overflow') return 'Work paused. Please shorten the task instructions or split the task into smaller parts.';
  if (reason === 'account_credits_exhausted' || reason === 'sandbox_credits_required') return 'Work paused. Check the available credits before continuing.';
  return 'Work paused. Please review the task before continuing.';
}

function summary(session: HarnessSession | null): string {
  const finish = session?.status === 'completed' && session.messages.findLast(message => message.role === 'tool' && message.toolCallId &&
    session.messages.some(previous => previous.toolCalls?.some(call => call.id === message.toolCallId && call.name === 'finish_task')));
  if (finish) {
    try {
      const value = JSON.parse(finish.content).output?.summary;
      if (typeof value === 'string') return value.slice(0, 12000);
    } catch { /* receipt may be an artifact reference */ }
  }
  if (session?.status === 'waiting' || session?.status === 'paused') return cycleNotice(session.status, session.reason || '');
  return session?.status !== 'running' && session?.reason || 'Agent cycle saved. Remaining work continues on the next cron tick.';
}

/** Cron lifecycle adapter. All model turns execute through instance/assistant. */
export async function runRequirementCycle(run: RequirementRun, handoff?: (version: number) => Promise<void>) {
  const store = createSessionStore();
  let admission: 'owner'|'shared'|undefined;
  const assertActive = async () => {
    await assertRequirementRun(run, false, current => {
      if (admission && current !== admission) throw new Error('Requirement runner assignment changed');
      admission = current;
    });
    await assertToolScreenAccess('requirement_context', { siteId: run.siteId, userId: run.userId });
  };
  let outcome = 'waiting';
  let reason = 'runtime_unavailable';
  let repoUrl: string | undefined;
  // A lost acknowledgement is not permission to project another outcome.
  let finishing = false;
  const finish = async (status: string, reason: string, message: string, checkpoint?: HarnessSession | null) => {
    finishing = true;
    if (handoff && status === 'running') {
      if (!checkpoint || checkpoint.id !== run.sessionId || checkpoint.status !== 'running' || checkpoint.pending ||
          !Number.isSafeInteger(checkpoint.version) || checkpoint.version < 1) throw new Error('Missing confirmed running checkpoint');
      return handoff(checkpoint.version);
    }
    if (status === 'not_claimed') return; // Never release a competing session's active claim.
    await finishRequirementCycle(run, status, reason, message, repoUrl);
    if (status === 'paused' && ['assistant_execution_context_overflow', 'cloud_runtime_stalled', 'assistant_billing_unconfirmed'].includes(reason)) {
      await writeRequirementInstanceLog(run, {
        key: `requirement-paused:${run.executionGeneration}`, log_type: 'system', message,
        details: { response_type: 'operational_notice' },
      }).catch(() => undefined);
    }
  };
  try {
    await assertActive();
    if (await evaluateRequirementCycleBudget(run)) {
      return { reqId: run.requirementId, sessionId: run.sessionId, status: 'paused' };
    }
    const existing = await store.load(run.sessionId, run.siteId);
    const routing = existing ? existing.request.executionRouting ?? { payer: 'platform' as const, siteId: run.siteId }
      : await admitAssistantRouting(run.siteId);
    return await withAssistantRouting(run.siteId, routing, async () => {
    // Routine admission belongs to runtime diagnostics, not the user timeline.
    console.info('[Requirement assistant] Cycle admitted.');
    const context = await loadRequirementContext(run);
    // Private configuration is loaded separately; the agent context deliberately omits raw metadata.
    const { data: privateRequirement, error: privateError } = await supabaseAdmin.from('requirements').select('metadata,type,cron')
      .eq('id', run.requirementId).eq('site_id', run.siteId).eq('user_id', run.userId).single();
    if (privateError || !privateRequirement) throw new Error('Requirement execution configuration unavailable');
    const hostContext = { ...context, requirement: { ...context.requirement, metadata: privateRequirement.metadata, type: privateRequirement.type } };
    const objective = [context.requirement.title, context.requirement.instructions, context.requirement.description]
      .filter(Boolean).join('\n\n').slice(0, 24000);
    if (resolveRequirementEnvironment(privateRequirement.metadata) === 'cloud') {
      const result = await runCloudRequirementCycle(run, objective, assertActive,
        async () => formatRequirementSnapshot(await loadRequirementSnapshot(run)), formatRequirementContext(context));
      await finish(result.status, result.session?.reason || '', summary(result.session), result.session);
      return { reqId: run.requirementId, sessionId: run.sessionId, status: result.status };
    }
    const configured = await buildRequirementProfile(run, hostContext, admission !== 'owner');
    repoUrl = configured.repository.url.replace(/\.git$/, '') + `/tree/${configured.branch}`;
    let session = await store.load(run.sessionId, run.siteId);
    if (!session) {
      const initial = createSession(sessionRequestSchema.parse({
        objective,
        repository: configured.repository,
        // Legacy snapshot fields are supplied by the schema for compatibility;
        // canonical execution uses credits and the per-cycle monetary budget check.
      }), run.sessionId);
      initial.request.requirementId = run.requirementId;
      initial.request.executionRouting = getExecutionRouting(run.siteId);
      await assertActive();
      await store.create(initial, { siteId: run.siteId, userId: run.userId });
      session = initial;
    }
    if (session.request.executionEnvironment === 'cloud' || session.request.requirementId !== run.requirementId || session.request.repository?.url !== configured.repository.url) {
      throw new Error('Requirement session binding changed');
    }
    const persistedRepository = session.request.repository!;
    // Prefer the saved VM, including uncommitted files, over cloning origin again.
    const { data: previous, error } = await supabaseAdmin.from('requirement_status').select('active_sandbox_id')
      .eq('requirement_id', run.requirementId).eq('site_id', run.siteId).eq('instance_id', run.instanceId)
      .not('active_sandbox_id', 'is', null).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (error) throw new Error('Existing requirement workspace lookup unavailable');
    const existingWorkspace = session.workspace?.id || previous?.active_sandbox_id;
    const { data: mapping, error: mappingError } = await supabaseAdmin.from('harness_requirement_runs').select('previous_session_id')
      .eq('requirement_id', run.requirementId).eq('site_id', run.siteId).eq('session_id', run.sessionId).single();
    if (mappingError) throw new Error('Requirement occurrence binding unavailable');
    let previousSessionId: string | undefined;
    if (mapping?.previous_session_id) {
      const priorSession = await store.load(mapping.previous_session_id, run.siteId);
      if (priorSession?.request.requirementId === run.requirementId && ['completed', 'cancelled'].includes(priorSession.status)) {
        previousSessionId = priorSession.id;
      }
    }
    let recoveryNotice = '';
    const outcomeResult = await executeRequirementAssistantWorkspace(run.sessionId, { siteId: run.siteId, userId: run.userId }, {
      profile: configured.profile, cronRun: run, assertExecution: assertActive, currentObjective: objective,
      assertCleanup: () => assertRequirementRun(run, true),
      context: `${formatRequirementContext(context)}\nIntended work branch: ${configured.branch}. Preserve existing uncommitted changes and all user restrictions.`,
      getContext: async () => [formatRequirementSnapshot(await loadRequirementSnapshot(run)), recoveryNotice].filter(Boolean).join('\n\n'),
      checkpoint: requirementCheckpointHook({ run, repositoryUrl: configured.repository.url,
        branch: configured.branch, baseRef: configured.repository.ref, profile: configured.profile, client: supabaseAdmin }),
      tools: async (workspace, host) => [...await createRequirementTools({ run }),
        ...createRequirementProvisioningTools({ run, profile: configured.profile, branch: configured.branch, host, workspace, assertActive })],
      openWorkspace: async input => {
        const opened = await openRequirementWorkspace({ ...input, repository: persistedRepository,
          existingWorkspace, previousSessionId, assertActive: input.assertActive! });
        const { workspace } = opened;
        if (opened.recoveredFrom) recoveryNotice = 'The previous sandbox was not found. This workspace was reprovisioned from the authorized Git repository. Only remotely persisted source can be recovered; prior uncommitted sandbox files and processes are not restored. Inspect current files before continuing and do not claim those changes survived.';
        await assertActive();
        // Non-destructive branch switch only at initial clone. Adopted working trees
        // keep their branch/dirty content; agent receives the intended branch in context.
        if (opened.selectBranch) {
          await selectRequirementBranch(workspace, configured.branch, input.signal);
        }
        await assertActive();
        const { error: recordError } = await supabaseAdmin.from('requirement_status').insert({
          requirement_id: run.requirementId, site_id: run.siteId, instance_id: run.instanceId, stage: 'in-progress',
          message: recoveryNotice || 'Agent workspace attached; validation and provisioning are available as tools.',
          active_sandbox_id: workspace.ref.id, repo_url: repoUrl,
        });
        if (recordError) throw new Error('Workspace reference could not be saved');
        return workspace;
      },
    });
    outcome = outcomeResult.status;
    session = await store.load(run.sessionId, run.siteId);
    reason = session?.reason || '';
    if (reason.includes('billing_unavailable_or_exhausted') || reason.includes('provider_admission_requires_operator')) {
      outcome = 'paused'; reason = reason.includes('billing_unavailable_or_exhausted') ? 'billing_unavailable_or_exhausted' : 'provider_admission_requires_operator';
      await store.control(run.sessionId, run.siteId, 'pause');
    }
    await finish(outcome, reason, outcome === 'paused' ? cycleNotice(outcome, reason) : summary(session), session);
    return { reqId: run.requirementId, sessionId: run.sessionId, status: outcome };
    });
  } catch (error) {
    if (finishing) throw error;
    recordCycleDiagnostic(run, 'admission', error);
    const failure = requirementCycleFailure(error);
    if (failure) {
      outcome = failure.status;
      reason = failure.reason;
    }
    // Never report an applied pause/outcome when its durable projection failed.
    // The workflow step has maxRetries=0; surface failure without replaying work.
    await finish(outcome, reason, cycleNotice(outcome, reason));
    return { reqId: run.requirementId, sessionId: run.sessionId, status: outcome };
  }
}