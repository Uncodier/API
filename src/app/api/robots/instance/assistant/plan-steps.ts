import { renewPlanLock } from './plan-lock-renewal';
import type { PlanExecutionLockResult, PlanStepExecutionResult } from './plan-execution-result';
export type { PlanExecutionLockResult, PlanStepExecutionResult } from './plan-execution-result';
export type { OrphanTurnFeedback } from '@/app/api/cron/orphan-plans/scope';
import type { OrphanClaim, OrphanTurnFeedback } from '@/app/api/cron/orphan-plans/scope';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { planStepWriter } from './plan-step-checkpoint';
import { processAssistantTurn } from './assistant-turn';
import { getPlanRouting } from '@/lib/services/workflow-robot/plan-routing';
import { withAssistantRouting } from './execution-routing';
import { isInsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import type { AssistantContext } from './types';
import { SkillsService } from '@/lib/services/skills-service';
import { requiredSkillsPrompt } from './skill-selection';
import { assignedPlanSkill, buildStepExecutionPrompt, stepMessages } from './step-execution-prompt';
import { createAssistantStepResult, isPlanStopCall, type AssistantStepResult } from './step-result';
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

/** Execute at most one turn of the selected step; ongoing work resumes from the DB. */
export async function executePlanStep(
  context: AssistantContext,
  plan: any,
  step: any,
  controlActionId?: string,
  lockToken?: string,
  orphan?: OrphanClaim,
  // A historical closing-turn input is not authority to cancel or to restrict ordinary work.
  legacyReportingFlag?: false | 'step' | 'workflow',
  feedback?: OrphanTurnFeedback,
): Promise<PlanStepExecutionResult> {
  'use step';
  // Node chunks (including multi-output fan-out) have a separate executor and
  // cannot be safely represented by a single native plan checkpoint.
  if (context.instanceNodeId) throw new Error('Node-bound execution cannot run a standalone plan step');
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
        orphan.instance_id !== instance_id || orphan.user_id !== user_id || context.recoveryScope ||
        context.instance?.user_id !== user_id || context.executionOptions.requirement_id) throw new Error('Orphan plan scope mismatch');
    const { assertOrphanActive } = await import('./orphan-step-guard');
    check = () => assertOrphanActive(orphan, lockToken);
    await check();
    if (context.customTools.length || context.interactiveRecovery || context.toolOverrides || context.agentType || context.expectedResultsAmount !== 1) throw new Error('Interactive tools unavailable to orphan plans');
    context = { ...context, executionMode: 'harness' };
  }
  const executionRouting = await getPlanRouting(plan.id, context.executionOptions.site_id);
  return withAssistantRouting(context.executionOptions.site_id, executionRouting,
    () => executeRoutedPlanStep({ ...context, executionRouting }, plan, step, legacyReportingFlag ? undefined : lockToken, controlActionId, orphan, check, feedback));
}

async function executeRoutedPlanStep(context: AssistantContext, plan: any, step: any, cancelLock?: string, controlActionId?: string,
  orphan?: OrphanClaim, check?: () => Promise<void>, feedback?: OrphanTurnFeedback): Promise<PlanStepExecutionResult> {
  // Workflow inputs are snapshots. Never reuse their checkpoint after another
  // execution has consumed it or changed the step's lifecycle/definition.
  let lookup = supabaseAdmin
    .from('instance_plans')
    .select('*')
    .eq('id', plan.id)
    .eq('instance_id', context.executionOptions.instance_id)
    .eq('site_id', context.executionOptions.site_id);
  if (orphan || controlActionId) lookup = lookup.eq('user_id', context.executionOptions.user_id).eq('status', 'in_progress');
  const { data: currentPlan, error: readError } = await lookup.maybeSingle();
  if (readError || typeof currentPlan?.updated_at !== 'string' || !currentPlan.updated_at) {
    if (orphan) throw new (await import('@/app/api/cron/orphan-plans/scope')).OrphanCheckpointError();
    throw new Error(`Failed to load authoritative plan ${plan.id}: ${readError?.message || 'plan or revision missing for this instance and site'}`);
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
  // A resumed turn must use the last completed turn's history, not replay its
  // original prompt. Store runtime state in result (not definition metadata).
  const checkpoint = step.result?.assistant_execution;
  if (checkpoint?.state === 'running' || checkpoint?.billingUnconfirmed || checkpoint?.inFlight ||
      (checkpoint && ['effectGateId','inFlightSince','lease_token','uncertainToolEffect'].some(key => Object.hasOwn(checkpoint,key)))) {
    throw new Error(`Plan step ${step.id} has an interrupted execution with uncertain effects; reconcile it before resuming.`);
  }
  if (!controlActionId && !orphan && checkpoint?.orphan_plan_claim_id) throw new Error('Orphan plan requires explicit resumption');
  if (orphan && checkpoint && (checkpoint.state !== 'exhausted' || checkpoint.orphan_plan_claim_id !== orphan.claim_id || checkpoint.awaitingInput || checkpoint.manualResumeOnly || checkpoint.recoveryBudgetExhausted)) throw new Error('Orphan checkpoint cannot be resumed');
  // 'exhausted' is the v1 DB wire token for a resumable checkpoint, not a stop decision.
  const resuming = checkpoint?.state === 'exhausted';
  const explicitResult = context.executionMode === 'harness' || checkpoint?.resultContractVersion === 2;
  if (checkpoint != null && (!resuming || checkpoint.version !== 1 || !Array.isArray(checkpoint.messages) || checkpoint.messages.length === 0)) {
    throw new Error(`Plan step ${step.id} has no valid continuation history; refusing to replay it.`);
  }
  const cycleBaselineAt = step.started_at || new Date().toISOString();
  const save = planStepWriter(currentPlan.updated_at, step.id, orphan, check);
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

  // This is only permission to offer the report on the first pristine turn. The
  // invocation's witness, live start/claim and exact DB revision settle it.
  const cancellable = Boolean(cancelLock && (orphan || (controlActionId && plan.metadata?.assistant_cancel_protocol === 2)) &&
    !resuming && !feedback && context.expectedResultsAmount === 1 && !context.instanceNodeId && !context.toolOverrides &&
    !context.imageAssets?.length && !context.customTools.length && !context.executionOptions.use_sdk_tools && !context.executionOptions.requirement_id &&
    plan.steps.every((s: any) => s.status === 'pending' && s.result == null && s.started_at == null && s.actual_output == null &&
      s.completed_at == null && s.error_message == null && (s.retry_count ?? 0) === 0 && (s.artifacts == null || (Array.isArray(s.artifacts) && !s.artifacts.length))));
  const resultCapture = explicitResult ? createAssistantStepResult(cancellable) : undefined;
  const modifiedContext: AssistantContext = {
    ...context,
    // A plan is a new, unattended actor even when its parent is a verified Ask turn.
    // Rebuild routed tools for that host; never reuse an interactive capability or selection.
    callerSource: 'background', catalogUserSession: undefined, leadBulkUserSession: undefined, planControlSession: undefined,
    connectorIdHint: undefined, connectorAgentId: undefined, approvedImport: undefined,
    systemPrompt: stepSystemPrompt + (resultCapture ? '\nSTEP RESULT PROTOCOL: Continue the approved plan without waiting for a routine resume. When blocked, assess the objective against the criteria and tool receipts; use an authorized alternative or recover missing evidence. A paused or failed report carries observations into the next inference on this same step, not a retry. Use plan_result completed with the deliverable in summary when the criteria are met (document gaps if allowed), or needs_input only for indispensable user input. Only completed advances. Never replay a confirmed or uncertain external effect.' : '') +
      (cancellable ? ' Before any operation, if no authorized approach can meet the plan objective, you may request cancelled alone, without a summary or other calls. Only the host can confirm cancellation.' : ''),
    customTools: resultCapture ? [...context.customTools.filter(tool => tool?.name !== 'plan_result'), resultCapture.tool] : context.customTools,
    executionOptions: {
      ...context.executionOptions,
      ...(resultCapture && { standalonePlanStep: true as const }),
      plan_id: plan.id, step_id: step.id,
      cycle_baseline_at: cycleBaselineAt,
    },
  };
  const owner = orphan?.claim_id ?? controlActionId;
  if (resultCapture) attachAssistantStepResult(modifiedContext, resultCapture.getResult, owner && cancelLock ? {
    host:'plan',workId:plan.id,stepId:step.id,owner,generation:0,
    assertActive: check ?? (async () => {
      if (!controlActionId || !await renewPlanLock(plan.id,cancelLock) ||
          !await confirmedStart(instance_id,site_id,user_id,plan.id,controlActionId)) throw Error('Plan ownership changed');
    }),
  } : undefined);
  const trace = cancellable ? (await import('./cancellation-trace')).attachCancellationTrace(modifiedContext) : undefined;

  const orphanHost = check && orphanTurn && (await import('./orphan-step-host')).attachOrphanStepHost(modifiedContext, check, orphanTurn.beforeWrite, currentMessages, Boolean(feedback) || resuming);

  let stepResult;
  if (resuming && checkpoint.awaitingInput === true) {
    currentMessages.push({ role: 'user', content: `Follow-up instruction for the pending step:\n${context.initialMessage}` });
  }
  let beforeReportTurn: any[] | undefined;
  let reported: AssistantStepResult | undefined;
  let isStepDone: boolean;
  const turns = 1;
  function stopResult(outcome: 'cancelled' | 'denied' | 'conflict' | 'unconfirmed'): PlanStepExecutionResult {
    // Never copy stop-batch prose, arguments, IDs, sibling results or usage to the workflow.
    return { text: outcome === 'cancelled' ? 'Plan cancelled before any step operation.' : '', messages: [], steps: [], usage: {}, isDone: false, turns,
      executionStatus: outcome === 'cancelled' ? 'cancelled' : outcome === 'denied' ? 'cancellation_denied' : outcome === 'conflict' ? 'cancellation_paused' : 'cancellation_unconfirmed' };
  }

  function insufficientCredits(): PlanStepExecutionResult {
    // Leave the consumed checkpoint fenced. A billing stop is not evidence
    // that a partially executed turn is safe to replay.
    return { executionStatus: 'insufficient_credits', isDone: false, resumeFromStepId: step.id,
      turns, text: '', messages: [], usage: {}, steps: [] };
  }

  async function pauseForReconciliation(): Promise<PlanStepExecutionResult> {
    // Keep the consumed running checkpoint. A fresh start must not skip this
    // step or replay an operation just because its acknowledgement was lost.
    await save({ plan_id: plan.id, instance_id: context.executionOptions.instance_id,
      site_id: context.executionOptions.site_id, status: 'paused' }, 'reconciliation pause');
    return { text: '', messages: [], steps: [], usage: {}, executionStatus: 'reconciliation_required', isDone: false, turns };
  }

  try {
    if (check) await check();
    if (resultCapture) beforeReportTurn = currentMessages;
    stepResult = await processAssistantTurn(modifiedContext, structuredClone(currentMessages));
    reported = resultCapture?.getResult();
    // A rejected or skipped stop can share its batch's narration with sibling
    // calls. Transcript evidence can veto persistence, never authorize the RPC.
    if (resultCapture && reported?.status !== 'cancelled' && (resultCapture.wasCancelRequested() ||
        stepResult.steps?.some((s: any) => s.toolCalls?.some((c: any) => isPlanStopCall(c.toolName, c.args))) ||
        stepResult.messages?.findLast((m: any) => m?.role === 'assistant')?.tool_calls?.some((c: any) => isPlanStopCall(c.function?.name, c.function?.arguments)))) {
      return stopResult('unconfirmed');
    }
    if (stepResult.planContextOverflow === true && !orphanTurn?.gateAttempted()) {
      // A first request build rejected the mandatory input, before admission.
      // Save the original (never hydrated/projected) rows and preserve prior
      // settled work. Do not announce success, retry unchanged, or report a write.
      try {
        await save({ plan_id: plan.id, instance_id, site_id, status: 'paused',
          steps: [{ id: step.id, status: 'in_progress', completed_at: null,
            error_message: 'Required plan context exceeds the model input budget. No turn was dispatched.',
            result: { ...step.result, assistant_execution: { version: 1, state: 'exhausted',
              ...(explicitResult && { resultContractVersion: 2 }), ...(orphan && { orphan_plan_claim_id: orphan.claim_id }),
              turns: resuming ? checkpoint.turns : 0, messages: currentMessages } } }] }, 'context budget pause');
      } catch {
        return { executionStatus: 'reconciliation_required', isDone: false, turns: 0, text: '', messages: [], usage: {}, steps: [] };
      }
      return { executionStatus: 'context_overflow', isDone: false, turns: 0, text: '', messages: [], usage: {}, steps: [] };
    }
    if (stepResult.recoveryUnavailable || stepResult.recoverableFailure) {
      // Conversation recovery is not evidence this plan turn settled.
      throw new Error('Assistant plan recovery unavailable; interrupted effects require reconciliation');
    }
    if (stepResult.creditExhausted) {
      if (orphanTurn) return (await import('./orphan-credit-stop')).unconfirmedOrphanBilling(orphanTurn.markBillingUnconfirmed);
      return insufficientCredits();
    }
    isStepDone = resultCapture ? reported?.status === 'completed' : stepResult.isDone;
    if (!isStepDone && (!Array.isArray(stepResult.messages) || !stepResult.messages.length)) {
      throw new Error('Missing plan continuation history');
    }
    orphanHost?.assertHistory(stepResult.messages, currentMessages);
    currentMessages = stepResult.messages;
  } catch (error: any) {
    if (resultCapture?.wasCancelRequested()) return stopResult('unconfirmed');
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
    if (isInsufficientCreditsError(error)) return insufficientCredits();
    console.error(`[PlanSteps] Step execution failed:`, error);
    return pauseForReconciliation();
  }

  if (reported?.status === 'cancelled') {
    if (!trace) return stopResult('unconfirmed');
    const recheck = cancelLock && controlActionId ? async () => {
      if (!await renewPlanLock(plan.id, cancelLock) || !await confirmedStart(instance_id, site_id, user_id, plan.id, controlActionId)) {
        throw new Error('Plan start no longer confirmed');
      }
    } : undefined;
    return stopResult(await save.cancel({ planId: plan.id, siteId: site_id, instanceId: instance_id, userId: user_id, controlActionId }, trace, recheck));
  }
  if (!isStepDone) {
    if (resultCapture && !reported && stepResult.isDone) currentMessages.push({ role: 'user', content:
      'Continue the plan from the saved evidence. Work on the remaining objective, report completed if the criteria are met, or ask for indispensable input.' });
    const observation = reported?.status === 'failed' || reported?.status === 'paused' ? reported : undefined;
    if (observation && !orphan && (!beforeReportTurn || !(await import('./manual-step-report')).hasSettledReport(beforeReportTurn, stepResult, observation))) {
      return pauseForReconciliation();
    }
    const continuation = observation && (recovery ?? await import('./orphan-step-recovery')).stepReportContext(step, currentMessages, observation);
    const question = reported?.status === 'needs_input' ? reported.question : undefined;
    await save({
      plan_id: plan.id,
      instance_id: context.executionOptions.instance_id,
      site_id: context.executionOptions.site_id,
      requirement_id: context.executionOptions.requirement_id,
      ...(orphan && question && { status: 'paused' }),
      steps: [{
        id: step.id,
        status: 'in_progress',
        completed_at: null,
        error_message: question || continuation?.summary || null,
        ...continuation?.fields,
        result: {
          ...step.result,
          assistant_execution: {
            version: 1,
            state: 'exhausted',
            ...(orphan && { orphan_plan_claim_id: orphan.claim_id }),
            ...(explicitResult ? { resultContractVersion: 2 } : {}),
            ...(question ? { awaitingInput: true } : {}),
            turns: (resuming ? Number(checkpoint.turns) || 0 : 0) + turns,
            // processAssistantTurn already dehydrates images for persistence.
            messages: continuation?.messages ?? currentMessages,
          },
        },
      }],
    }, 'continuation checkpoint');
    // The acknowledged DB checkpoint owns the history. Do not duplicate
    // growing transcripts in the workflow's durable return values.
    if (question) return { text: question, messages: [], steps: [], usage: stepResult.usage,
      executionStatus: 'needs_input', isDone: false, turns, resumeFromStepId: step.id };
    return { text: '', messages: [], steps: [], usage: stepResult.usage, executionStatus: 'checkpointed', isDone: false, turns };
  }

  await save({
    plan_id: plan.id,
    instance_id: context.executionOptions.instance_id,
    site_id: context.executionOptions.site_id,
    requirement_id: context.executionOptions.requirement_id,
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

// A single turn can perform non-idempotent tool calls. Only continue from
// acknowledged checkpoints; an automatic step retry could replay those effects.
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
