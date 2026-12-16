import { renewPlanLock } from './plan-lock-renewal';
import type { PlanExecutionLockResult, PlanStepExecutionResult } from './plan-execution-result';
export type { PlanExecutionLockResult, PlanStepExecutionResult } from './plan-execution-result';
export type { OrphanTurnFeedback } from '@/app/api/cron/orphan-plans/scope';
import type { OrphanClaim, OrphanTurnFeedback } from '@/app/api/cron/orphan-plans/scope';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { updateInstancePlanCore } from '@/app/api/agents/tools/instance_plan/update/core';
import { processAssistantTurn } from './assistant-turn';
import { getPlanRouting } from '@/lib/services/workflow-robot/plan-routing';
import { withAssistantRouting } from './execution-routing';
import { isInsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import type { AssistantContext } from './types';
import { SkillsService } from '@/lib/services/skills-service';
import { requiredSkillsPrompt } from './skill-selection';
import { assignedPlanSkill, buildStepExecutionPrompt, stepMessages } from './step-execution-prompt';
import { createAssistantStepResult } from './step-result';
import { attachAssistantStepResult } from './requirement-host';
import { SandboxService } from '@/lib/services/sandbox-service';
import { getRedisClient } from '@/lib/utils/redis-client';
import { resolveAssistantPlanOwnership, type AssistantPlanOwnership } from './plan-ownership';

const RELEASE_PLAN_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/** Select eligible work for the legacy harness; tool-started runs never use this fallback. */
export async function getActiveInstancePlan(
  instanceId: string,
  siteId: string,
  requirementId?: string,
) {
  'use step';
  for (const status of ['in_progress', 'active', 'pending'] as const) {
    const buildQuery = () => supabaseAdmin
      .from('instance_plans')
      .select('*')
      .eq('instance_id', instanceId)
      .eq('site_id', siteId)
      .eq('status', status)
      .is('metadata->>orphan_plan_action_id', null)
      .or('metadata->>workflow_run.is.null,metadata->>workflow_run.eq.false')
      .or('metadata->>workflow_template.is.null,metadata->>workflow_template.eq.false')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(1);

    if (requirementId) {
      const { data: owned, error: ownedError } = await buildQuery()
        .contains('metadata', { requirement_id: requirementId })
        .maybeSingle();
      if (ownedError) {
        throw new Error(`Failed to load requirement plan: ${ownedError.message}`);
      }
      if (owned) return owned;

      const { data: legacy, error: legacyError } = await buildQuery()
        .is('metadata->>requirement_id', null)
        .maybeSingle();
      if (legacyError) {
        throw new Error(`Failed to load legacy requirement plan: ${legacyError.message}`);
      }
      if (legacy) return legacy;
      continue;
    }

    const { data, error } = await buildQuery().maybeSingle();
    if (error) throw new Error(`Failed to load active plan: ${error.message}`);
    if (data) return data;
  }

  return null;
}

async function confirmedStart(instanceId: string, siteId: string, userId: string, planId: string, actionId: string) {
  const { confirmedPlanControlStart } = await import('./plan-control-store');
  return confirmedPlanControlStart({ instanceId, siteId, userId, actionId }, planId);
}

/** Read the exact actor-owned target; never substitute the newest plan. */
export async function getContinuedPlanStep(instanceId: string, siteId: string, userId: string, planId: string, actionId?: string) {
  'use step';
  if (actionId && !await confirmedStart(instanceId, siteId, userId, planId, actionId)) return null;
  const { data, error } = await supabaseAdmin.from('instance_plans').select('*')
    .eq('id', planId).eq('site_id', siteId).eq('instance_id', instanceId).eq('user_id', userId)
    .in('status', ['active','in_progress']).maybeSingle();
  if (error || !data || data.metadata?.workflow_run || data.metadata?.workflow_template || data.metadata?.requirement_id ||
      !Array.isArray(data.steps) || !data.steps.some((s: any) => ['pending','in_progress'].includes(s?.status))) return null;
  return data;
}

/** A durable, read-only boundary: unlike the initial context this sees work
 * created by tools during the current conversation. It does not claim cron work.
 */
export async function getAssistantPlanOwnershipStep(
  context: AssistantContext,
  plan: any,
): Promise<AssistantPlanOwnership> {
  'use step';
  const ownership = await resolveAssistantPlanOwnership({
    instanceId: context.executionOptions.instance_id,
    siteId: context.executionOptions.site_id,
    planRequirementId: plan?.metadata?.requirement_id,
    contextRequirementId: context.executionOptions.requirement_id || context.instance?.requirement_id,
    contextHasLinkedRequirement: context.hasLinkedRequirement,
  });
  if (ownership.state === 'managed' && plan?.steps?.some((step: any) =>
    ['running', 'exhausted'].includes(step.result?.assistant_execution?.state))) {
    return { state: 'unavailable', reason: 'interactive_checkpoint_requires_reconciliation' };
  }
  return ownership;
}

// Require persistence acknowledgement before tools, resumption or success.
async function persistPlanStepUpdate(params: any, phase: string, expectedUpdatedAt?: string, orphanActorId?: string) {
  const result: { success?: boolean; error?: unknown; data?: any } | null | undefined =
    await updateInstancePlanCore(params, { trustedRunner: true, ...(expectedUpdatedAt && { expectedUpdatedAt }), ...(orphanActorId && { orphanActorId }) });
  if (result?.success !== true) {
    throw new Error(`Failed to persist plan step ${phase}: ${String(result?.error || 'write was not acknowledged')}`);
  }
  if (orphanActorId && (typeof result.data?.updated_at !== 'string' || !result.data.updated_at || result.data.updated_at === expectedUpdatedAt)) {
    throw new Error('Missing orphan checkpoint acknowledgement');
  }
  return result.data?.updated_at as string | undefined;
}

/** Execute a single step of the instance plan. */
export async function executePlanStep(
  context: AssistantContext,
  plan: any,
  step: any,
  controlActionId?: string,
  lockToken?: string,
  orphan?: OrphanClaim,
  closingTurn: false | 'step' | 'workflow' = false,
  feedback?: OrphanTurnFeedback,
): Promise<PlanStepExecutionResult> {
  'use step';
  if (controlActionId) {
    const { instance_id, site_id, user_id } = context.executionOptions;
    if (context.recoveryScope?.userMessageLogId !== controlActionId || !await confirmedStart(instance_id, site_id, user_id, plan.id, controlActionId) ||
        !lockToken || !await renewPlanLock(plan.id, lockToken)) {
      return { executionStatus: 'deferred', ownership: { state: 'unavailable', reason: 'plan_control_unavailable' },
        isDone: false, text: '', messages: [], usage: {}, steps: [], turns: 0 };
    }
    context = { ...context, executionMode: 'harness' };
  }
  // Legacy Ask/harness runs also span durable invocations. Renew only the
  // lock already acquired by this workflow, never acquire a replacement here.
  if (lockToken && !controlActionId && !orphan && !await renewPlanLock(plan.id, lockToken)) {
    return { executionStatus: 'deferred', ownership: { state: 'unavailable', reason: 'plan_lock_lost' },
      isDone: false, text: '', messages: [], usage: {}, steps: [], turns: 0 };
  }
  let check: (() => Promise<void>) | undefined;
  if (orphan) {
    const { site_id, instance_id, user_id } = context.executionOptions;
    if (controlActionId || !lockToken || orphan.plan_id !== plan.id || orphan.site_id !== site_id ||
        orphan.instance_id !== instance_id || orphan.user_id !== user_id || context.recoveryScope || context.instanceNodeId ||
        context.instance?.user_id !== user_id || context.executionOptions.requirement_id) throw new Error('Orphan plan scope mismatch');
    const { assertOrphanActive } = await import('./orphan-step-guard');
    check = () => assertOrphanActive(orphan, lockToken);
    await check();
    if (context.customTools.length || context.interactiveRecovery || context.toolOverrides || context.agentType || context.expectedResultsAmount !== 1) throw new Error('Interactive tools unavailable to orphan plans');
    context = { ...context, executionMode: 'harness' };
  }
  const executionRouting = await getPlanRouting(plan.id, context.executionOptions.site_id);
  return withAssistantRouting(context.executionOptions.site_id, executionRouting,
    () => executeRoutedPlanStep({ ...context, executionRouting }, plan, step, Boolean(lockToken), controlActionId, orphan, check, closingTurn, feedback));
}

async function executeRoutedPlanStep(context: AssistantContext, plan: any, step: any, durableTurn: boolean, controlActionId?: string,
  orphan?: OrphanClaim, check?: () => Promise<void>, closingTurn: false | 'step' | 'workflow' = false, feedback?: OrphanTurnFeedback): Promise<PlanStepExecutionResult> {
  // Workflow inputs are snapshots. Never reuse their checkpoint after another
  // execution has consumed it or changed the step's lifecycle/definition.
  let lookup = supabaseAdmin
    .from('instance_plans')
    .select('*')
    .eq('id', plan.id)
    .eq('instance_id', context.executionOptions.instance_id)
    .eq('site_id', context.executionOptions.site_id);
  if (orphan) lookup = lookup.eq('user_id', orphan.user_id).eq('status', 'in_progress');
  const { data: currentPlan, error: readError } = await lookup.maybeSingle();
  if (readError || !currentPlan || ((controlActionId || orphan) && !currentPlan.updated_at)) {
    if (orphan) throw new (await import('@/app/api/cron/orphan-plans/scope')).OrphanCheckpointError();
    throw new Error(`Failed to load authoritative plan ${plan.id}: ${readError?.message || 'plan not found for this instance and site'}`);
  }
  const currentStep = Array.isArray(currentPlan.steps)
    ? currentPlan.steps.find((candidate: any) => candidate.id === step.id)
    : undefined;
  if (!['pending', 'active', 'in_progress'].includes(currentPlan.status) ||
      !currentStep || !['pending', 'in_progress'].includes(currentStep.status)) {
    throw new Error(`Refusing to execute plan step ${step.id}: authoritative plan or step is not runnable.`);
  }
  if (currentPlan.metadata?.orphan_plan_action_id && !controlActionId && !orphan) throw new Error('Orphan plan requires a scheduler claim or explicit start');
  plan = currentPlan;
  step = currentStep;
  console.log(`[PlanSteps] Executing step ${step.order}: ${step.title}`);
  // A plan can become managed after workflow admission. Never cancel its
  // pending backlog or run it without the requirement runner's ownership lease.
  const ownership = await resolveAssistantPlanOwnership({
    instanceId: context.executionOptions.instance_id,
    siteId: context.executionOptions.site_id,
    planRequirementId: plan.metadata?.requirement_id,
    contextRequirementId: context.executionOptions.requirement_id || context.instance?.requirement_id,
    contextHasLinkedRequirement: context.hasLinkedRequirement,
  });
  if (ownership.state !== 'standalone') {
    const unsafeCheckpoint = plan.steps.some((candidate: any) =>
      ['running', 'exhausted'].includes(candidate.result?.assistant_execution?.state));
    return { executionStatus: 'deferred', isDone: false,
      ownership: unsafeCheckpoint ? { state: 'unavailable', reason: 'interactive_checkpoint_requires_reconciliation' } : ownership,
      text: '', messages: [], usage: {}, steps: [], turns: 0 };
  }
  // A resumed batch must use the last completed turn's history, not replay its
  // original prompt. Store runtime state in result (not definition metadata).
  const checkpoint = step.result?.assistant_execution;
  if (checkpoint?.state === 'running') {
    throw new Error(`Plan step ${step.id} has an interrupted execution with uncertain effects; reconcile it before resuming.`);
  }
  if (!controlActionId && !orphan && checkpoint?.orphan_plan_claim_id) throw new Error('Orphan plan requires explicit resumption');
  if (orphan && checkpoint && (checkpoint.state !== 'exhausted' || checkpoint.orphan_plan_claim_id !== orphan.claim_id || checkpoint.awaitingInput || checkpoint.manualResumeOnly || checkpoint.recoveryBudgetExhausted)) throw new Error('Orphan checkpoint cannot be resumed');
  const resuming = checkpoint?.state === 'exhausted';
  const explicitResult = Boolean(closingTurn) || context.executionMode === 'harness' || checkpoint?.resultContractVersion === 2;
  if (resuming && (checkpoint.version !== 1 || !Array.isArray(checkpoint.messages) || checkpoint.messages.length === 0)) {
    throw new Error(`Plan step ${step.id} has no valid continuation history; refusing to replay it.`);
  }
  const cycleBaselineAt = step.started_at || new Date().toISOString();
  let version: string | undefined = (orphan || controlActionId) ? currentPlan.updated_at : undefined;
  async function save(params: any, phase: string, gateId?: string) {
    if (check) await check();
    try {
      const next = await persistPlanStepUpdate(params, phase, version, orphan?.user_id);
      if (controlActionId && params.steps?.[0]?.result?.assistant_execution?.manualReportOnly && (!next || next === version)) throw new Error('Manual recovery checkpoint unacknowledged');
      version = orphan || controlActionId ? next : undefined;
    } catch (error) {
      if (orphan && gateId && version && check) {
        // The gate CAS may have committed without its reply. Confirm only this
        // invocation's exact marker; never resend the CAS or run another turn.
        const { readBackOrphanGate } = await import('./orphan-gate-readback');
        await check();
        const revision = await readBackOrphanGate(orphan, step.id, gateId, params.steps[0].result.assistant_execution, version);
        if (revision) {
          await check();
          version = revision;
          return;
        }
      }
      if (orphan) throw new (await import('@/app/api/cron/orphan-plans/scope')).OrphanCheckpointError();
      throw error;
    }
  }
  let currentMessages = resuming ? [...checkpoint.messages] : stepMessages(context, step);
  const recovery = orphan || controlActionId ? await import('./orphan-step-recovery') : undefined;
  recovery?.addDirectStepContext(step, plan.steps, currentMessages, !resuming, orphan ? feedback : undefined);
  const orphanTurn = orphan && await (await import('./orphan-step-host')).startOrphanTurn(orphan, step, currentMessages, cycleBaselineAt, save);
  if (!orphan) await save({
    plan_id: plan.id,
    instance_id: context.executionOptions.instance_id,
    site_id: context.executionOptions.site_id,
    requirement_id: context.executionOptions.requirement_id,
    steps: [{
      id: step.id,
      status: 'in_progress',
      completed_at: null,
      error_message: null,
      // Consume the checkpoint before any effects. If the process dies or a
      // write fails after a tool ran, a new run must not reuse stale history.
      result: { ...step.result, assistant_execution: { version: 1, state: 'running',
        ...(controlActionId && { plan_control_action_id: controlActionId }),
        ...(explicitResult ? { resultContractVersion: 2 } : {}) } },
      ...(step.started_at ? {} : { started_at: cycleBaselineAt }),
    }]
  }, 'start checkpoint');

  let skill: { name: string; content: string } | undefined;
  const skillName = assignedPlanSkill(step);
  if (skillName) {
    const matched = await SkillsService.getSkillBySlugForSite(context.executionOptions.site_id, skillName);
    if (matched) {
      console.log(`[PlanSteps] Injecting skill "${skillName}" for step ${step.order}`);
      skill = { name: matched.name, content: matched.content };
    } else {
      console.warn(`[PlanSteps] Skill "${skillName}" not found, continuing without it`);
    }
  }

  const { instance_id, site_id, user_id } = context.executionOptions;
  const workspaceToolsAvailable = context.customTools.some(tool => tool?.name?.startsWith('sandbox_'));
  const stepSystemPrompt = buildStepExecutionPrompt({
    plan,
    step,
    instanceId: instance_id,
    siteId: site_id,
    userId: user_id,
    initialMessage: context.initialMessage,
    skill,
    unavailableSkill: skillName && !skill ? skillName : undefined,
    requiredSkillsContext: requiredSkillsPrompt(context.selectedSkills),
    workspace: workspaceToolsAvailable ? {
      workingDirectory: SandboxService.WORK_DIR,
      cycleBaselineAt,
      checkpointAvailable: context.customTools.some(tool => tool?.name === 'sandbox_push_checkpoint'),
    } : undefined,
  });

  const resultCapture = explicitResult ? createAssistantStepResult() : undefined;
  const closingInstruction = '\nFINAL REPORTING TURN: The work budget for this batch has been reached. Do not start new work. Use the saved observations. If the step objective is already met, call plan_result completed with the deliverable. If essential input is missing, call plan_result needs_input. Otherwise reply directly in the user’s language with confirmed progress, what remains and a useful next action. A progress report leaves the step resumable; the turn limit is not a failure.';
  const modifiedContext: AssistantContext = {
    ...context,
    // A plan is a new, unattended actor even when its parent is a verified Ask turn.
    // Rebuild routed tools for that host; never reuse an interactive capability or selection.
    callerSource: 'background', catalogUserSession: undefined, leadBulkUserSession: undefined, planControlSession: undefined,
    connectorIdHint: undefined, connectorAgentId: undefined, approvedImport: undefined,
    systemPrompt: stepSystemPrompt + (closingTurn ? closingInstruction : resultCapture ? '\nSTEP TERMINAL PROTOCOL: use plan_result with completed/failed and summary, or needs_input and question. Plain text, a plan proposal or a question is not completion. Ask for missing essential input using needs_input; do not complete unfinished work.' : ''),
    customTools: resultCapture ? [...context.customTools.filter(tool => tool?.name !== 'plan_result'), resultCapture.tool] : context.customTools,
    ...(closingTurn && resultCapture && { preResponseOnly: true, customTools: [resultCapture.tool] }),
    executionOptions: {
      ...context.executionOptions,
      ...(closingTurn && { use_sdk_tools: false }),
      plan_id: plan.id, step_id: step.id,
      cycle_baseline_at: cycleBaselineAt,
    },
  };
  if (resultCapture) attachAssistantStepResult(modifiedContext, resultCapture.getResult);

  const orphanHost = check && orphanTurn && (await import('./orphan-step-host')).attachOrphanStepHost(modifiedContext, check, orphanTurn.beforeWrite, currentMessages, Boolean(feedback) || (step.retry_count ?? 0) > 0);

  // Each native-plan invocation owns at most one model turn. The workflow can
  // continue from a committed, acknowledged checkpoint in another durable step.
  let stepResult;
  if (resuming && checkpoint.awaitingInput === true) {
    currentMessages.push({ role: 'user', content: `Follow-up instruction for the pending step:\n${context.initialMessage}` });
  }
  const preManualTurn = controlActionId ? structuredClone(currentMessages) : undefined;
  let isStepDone = false;
  let turns = 0;
  // The token-less batch is for legacy invocations only. Current workflows
  // always supply their lock and own the work budget across durable turns.
  const MAX_STEP_TURNS = durableTurn || closingTurn ? 1 : 10;

  try {
    while (!isStepDone && turns < MAX_STEP_TURNS) {
      turns++;
      console.log(`[PlanSteps] Executing turn ${turns} for step ${step.order}`);
      
      if (check) await check();
      stepResult = await processAssistantTurn(modifiedContext, orphan ? structuredClone(currentMessages) : currentMessages);
      if (stepResult.recoveryUnavailable) {
        // Plan effects retain their existing terminal/reconciliation boundary;
        // the conversation-only interruption envelope is not a completed turn.
        throw new Error('Assistant plan recovery unavailable; interrupted effects require reconciliation');
      }
      if (stepResult.creditExhausted) {
        if (orphanTurn) return (await import('./orphan-credit-stop')).unconfirmedOrphanBilling(orphanTurn.markBillingUnconfirmed);
        return { ...stepResult, output: null, usage: {}, steps: [], turns,
          executionStatus: 'exhausted', isDone: false, resumeFromStepId: step.id };
      }
      
      // Update state
      orphanHost?.assertHistory(stepResult.messages, currentMessages);
      currentMessages = stepResult.messages;
      if (resultCapture) {
        const reported = resultCapture.getResult();
        isStepDone = reported?.status === 'completed';
        if (reported?.status === 'needs_input' || reported?.status === 'failed') break;
        if (!closingTurn && !reported && stepResult.isDone) currentMessages.push({ role: 'user', content:
          'The step has no explicit result yet. If essential information is missing, use plan_result needs_input with your question. Otherwise report completed/failed honestly; prose alone does not complete the step.' });
      } else isStepDone = stepResult.isDone;

    }
    
    if (!stepResult) {
        throw new Error('No result from assistant execution');
    }

  } catch (error: any) {
      if (orphan && orphanTurn) {
        // We already have a model decision. A missing gate acknowledgement
        // isn't a read-only model failure, even if the pre-gate checkpoint survived.
        if (orphanTurn.gateUnconfirmed()) return { executionStatus:'reconciliation_required', isDone:false,
          turns, text:'', messages:[], usage:{}, steps:[] };
        if (orphanTurn.gateAttempted()) throw error;
        const { saveDeniedOrphanTurn } = await import('./orphan-credit-stop');
        return saveDeniedOrphanTurn(error, modifiedContext, orphan, step, currentMessages,
          resuming ? Number(checkpoint.turns) || 0 : 0, save, orphanTurn.markBillingUnconfirmed);
      }
      // Billing is not a product failure. Keep the incomplete step and its
      // consumed checkpoint; never replay effects after an unpaid model turn.
      if (isInsufficientCreditsError(error)) throw error;
      console.error(`[PlanSteps] Step execution failed:`, error);
      
      // Uncertain effects retain their consumed checkpoint; never start a later step.
      // Update step status to failed
      await save({
        plan_id: plan.id,
        instance_id: context.executionOptions.instance_id,
        site_id: context.executionOptions.site_id,
        requirement_id: context.executionOptions.requirement_id,
        steps: [{
            id: step.id,
            status: 'failed',
            error_message: error.message,
            completed_at: new Date().toISOString(),
        }]
      }, 'failure');
      throw error;
  }

  const reported = resultCapture?.getResult();
  const manualRetry = reported?.status === 'failed' && preManualTurn && version && version !== currentPlan.updated_at &&
    !context.instanceNodeId && context.expectedResultsAmount === 1 && (await import('./manual-step-report')).manualReportOnly(step, preManualTurn, stepResult, reported.summary);
  const retry = reported?.status === 'failed' && recovery && (orphan || manualRetry) ? recovery.reportedFailure(step, currentMessages, reported.summary, Boolean(closingTurn)) : undefined;
  if (reported?.status === 'failed' && !retry) {
    await save({ plan_id: plan.id, instance_id: context.executionOptions.instance_id,
      site_id: context.executionOptions.site_id, status: 'failed', steps: [{ id: step.id, status: 'failed', actual_output: reported.summary,
        error_message: reported.summary, completed_at: new Date().toISOString(),
        result: { ...step.result, assistant_execution: null } }] }, 'reported failure');
    return { ...stepResult, text: reported.summary, isDone: false, executionStatus: 'failed', turns, resumeFromStepId: step.id };
  }
  if (!isStepDone) {
    const question = reported?.status === 'needs_input' ? reported.question : undefined;
    // Only publish prose from the dedicated reporting invocation, not a tool
    // result, a truncated generation, or narration from an ordinary work turn.
    const report = closingTurn && !reported ? (stepResult.isDone && typeof stepResult.text === 'string' && stepResult.text.trim()) ||
      'Work paused at the turn budget. The current step is incomplete; resume it from the saved progress.' : undefined;
    const reason = question || retry?.reason || (closingTurn ? 'Work paused at the turn budget; progress saved.'
      : durableTurn ? 'Partial progress saved at a turn boundary.'
      : `Turn limit reached (${MAX_STEP_TURNS}); this step is incomplete and can be resumed from its saved history.`);
    await save({
      plan_id: plan.id,
      instance_id: context.executionOptions.instance_id,
      site_id: context.executionOptions.site_id,
      requirement_id: context.executionOptions.requirement_id,
      ...((retry?.paused || report || (orphan && question)) && { status: 'paused' }),
      steps: [{
        id: step.id,
        status: 'in_progress',
        completed_at: null,
        error_message: reason,
        ...(closingTurn && (report || question) && { actual_output: report || question }),
        ...retry?.fields,
        result: {
          ...step.result,
          assistant_execution: {
            version: 1,
            state: 'exhausted',
            ...(orphan && { orphan_plan_claim_id: orphan.claim_id }),
            ...(explicitResult ? { resultContractVersion: 2 } : {}),
            ...(question ? { awaitingInput: true } : {}),
            ...(manualRetry && { manualReportOnly: true }),
            ...(retry?.paused && { recoveryBudgetExhausted: true }),
            turns: (resuming ? Number(checkpoint.turns) || 0 : 0) + turns,
            // processAssistantTurn already dehydrates images for persistence.
            messages: retry?.messages ?? currentMessages,
          },
        },
      }],
    }, 'exhaustion checkpoint');
    if (retry) stepResult = { ...stepResult, text: retry.fields.actual_output, messages: retry.messages, steps: [], output: null };
    // The acknowledged checkpoint owns the history. Do not duplicate up to
    // 100 growing transcripts in the workflow's durable return values.
    if (report) return { text: report, messages: [], steps: [], usage: stepResult.usage, executionStatus: 'progress_report', isDone: false, turns, resumeFromStepId: step.id };
    if (durableTurn && !closingTurn && !question && !retry?.paused) return { text: '', messages: [], steps: [], usage: stepResult.usage, executionStatus: 'checkpointed', isDone: false, turns };
    return { ...stepResult, ...(question ? { text: question } : {}), isDone: false,
      executionStatus: question ? 'needs_input' : 'exhausted', turns, resumeFromStepId: step.id };
  }

  await save({
    plan_id: plan.id,
    instance_id: context.executionOptions.instance_id,
    site_id: context.executionOptions.site_id,
    requirement_id: context.executionOptions.requirement_id,
    ...(orphan && closingTurn === 'workflow' && plan.steps.some((s: any) => s.id !== step.id && s.status !== 'completed') && { status: 'paused' }),
    steps: [{
      id: step.id,
      status: 'completed',
      actual_output: reported?.status === 'completed' ? reported.summary : stepResult.text,
      completed_at: new Date().toISOString(),
      error_message: null,
      result: { ...step.result, ...recovery?.completedEvidence(currentMessages), assistant_execution: null },
    }]
  }, 'completion');

  return { ...stepResult, ...(reported?.status === 'completed' ? { text: reported.summary } : {}), isDone: true, executionStatus: 'completed', turns };
}

// This durable step contains multiple non-idempotent tool calls. The SDK's
// default three retries would replay the entire batch, including prior effects.
// Exhaustion returns a checkpoint instead; ambiguous failures need reconciliation.
executePlanStep.maxRetries = 0;

export async function acquirePlanExecutionLockStep(
  planId: string,
): Promise<PlanExecutionLockResult> {
  'use step';
  try {
    const redis = getRedisClient();
    const lockKey = `workflow_lock:plan:${planId}`;
    const token = crypto.randomUUID();
    const result = await redis.set(lockKey, token, 'EX', 900, 'NX');
    return result === 'OK'
      ? { state: 'acquired', token }
      : { state: 'contended' };
  } catch (error) {
    console.error(`[PlanSteps] Error acquiring lock for plan ${planId}:`, error);
    return { state: 'unavailable' };
  }
}

acquirePlanExecutionLockStep.maxRetries = 0;

export async function releasePlanExecutionLockStep(
  planId: string,
  token: string,
): Promise<boolean> {
  'use step';
  try {
    const redis = getRedisClient();
    const lockKey = `workflow_lock:plan:${planId}`;
    const released = await redis.eval(
      RELEASE_PLAN_LOCK_SCRIPT,
      1,
      lockKey,
      token,
    );
    return Number(released) === 1;
  } catch (error) {
    console.error(`[PlanSteps] Error releasing lock for plan ${planId}:`, error);
    return false;
  }
}
releasePlanExecutionLockStep.maxRetries = 0;
