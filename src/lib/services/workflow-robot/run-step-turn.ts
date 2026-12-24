import { prepareAssistantContext } from '@/app/api/robots/instance/assistant/assistant-context';
import { processAssistantTurn } from '@/app/api/robots/instance/assistant/assistant-turn-core';
import { attachAssistantStepResult } from '@/app/api/robots/instance/assistant/requirement-host';
import { fetchStepLogHistoryText } from '@/app/api/cron/shared/step-history-builder';
import { CustomerRoutingError, getExecutionRouting } from '@/lib/services/ai/customer-routing';
import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { capturePlanTurnCursor, hasFreshPlanTurn } from '@/lib/services/robot-instance/plan-turn-progress';
import { hasUnknownToolEffect } from '@/lib/services/robot-instance/assistant-recovery-tool-effect';
import { createWorkflowToolExecutionTracker } from './execution-tracker';
import { createWorkflowPlanResultCapture } from './plan-result';
import { buildWorkflowStepPrompt } from './step-prompt';
import { workflowStepRequiresBrowser } from './browser';
import { workflowStepStringList } from './step-config';
import { ensureWorkflowSandbox } from './sandbox-workspace';
import { workflowRelationPrompt } from './relation-routing';
import { parseWorkflowExpectedOutputContract } from './result-shape';
import { readWorkflowResultContractVersion } from './result-contract';
import { buildWorkflowRetryContext, interpolateWorkflowText, resolveMaxRetries } from './retry';
import type { WorkflowTurnPayload } from './turn-checkpoint';
import { SandboxBillingError } from '@/lib/services/billing/sandbox-billing';

type Turn = { status: 'ready' | 'reported' | 'credit_exhausted' | 'plan_context_overflow' | 'provider_rejected'; payload: WorkflowTurnPayload }
  | { status: 'reconciliation_required' | 'no_progress' };

/** In process, behind the running CAS. No SDK step ever sees a tool closure,
 * model transcript, private receipts, sandbox credentials or a claim token. */
export async function runStepTurn(plan: any, originalStep: any, steps: any[], previous: Record<string, unknown>,
  saved: WorkflowTurnPayload | null, persistSandboxId: (id: string) => Promise<void>, assertActive: () => Promise<void>, admissionId: string,
): Promise<Turn> {
  const step = { ...originalStep, expected_output: parseWorkflowExpectedOutputContract(originalStep.expected_output, originalStep).suggestion || originalStep.expected_output };
  const trigger = plan.metadata.trigger_payload || {};
  const dryRun = Boolean(plan.metadata.dry_run);
  const browser = workflowStepRequiresBrowser(step);
  const needsSandbox = browser || step.requires_sandbox || step.metadata?.requires_sandbox;
  const attempt = step.retry_count || 0;
  const initial = `[${dryRun ? 'DRY RUN' : 'LIVE'}] Execute step ${step.order}: ${step.title}. ` + (attempt
    ? `This is retry ${attempt}; follow the recovery plan if provided.` : step.instructions || '');
  let before: WorkflowTurnPayload = saved ?? { messages: [{ role: 'user', content: initial }], executions: [], turns: 0, lastText: '' };
  // The runner and private begin CAS have consumed this exact explicit-resume
  // witness. Don't carry an old stop request into a subsequent healthy turn.
  if (before.stopReason) { const { stopReason: _consumed, ...prior } = before; before = prior; }
  if ((saved?.sandboxId && !needsSandbox) || (needsSandbox && saved?.turns && !saved.sandboxId)) throw new Error('Workflow workspace changed');
  let sandbox;
  if (needsSandbox) {
    try {
      sandbox = await ensureWorkflowSandbox({ runPlanId: plan.id, title: plan.title,
        siteId: plan.site_id, instanceId: plan.instance_id, requiresBrowser: browser,
        browserAllowedDomains: workflowStepStringList(step, 'browser_allowed_domains'),
        browserSecretNames: workflowStepStringList(step, 'browser_secret_names'),
        requiredStoredId: saved?.sandboxId, persistId: persistSandboxId });
    } catch (error) {
      if (error instanceof SandboxBillingError && error.code === 'insufficient_credits') return { status: 'credit_exhausted', payload: before };
      throw error;
    }
    before = { ...before, sandboxId: sandbox.sandboxId };
  }
  const retryContext = attempt > 0 ? buildWorkflowRetryContext({
    errorMessage: step.error_message || 'Unknown error', retryCount: attempt, maxRetries: resolveMaxRetries(step.max_retries),
    lastOutput: step.actual_output, step, triggerSnippet: JSON.stringify(trigger, null, 2),
    historyText: await fetchStepLogHistoryText(plan.instance_id, plan.id, step.id, plan.site_id),
    recoveryPlan: interpolateWorkflowText(step.recovery_plan || '', { trigger, steps: previous }),
  }) : '';
  const tracker = createWorkflowToolExecutionTracker(saved?.executions);
  const version = readWorkflowResultContractVersion(plan.metadata);
  const capture = createWorkflowPlanResultCapture(step, { resultContractVersion: version, executionTracker: tracker,
    requireToolExecution: step.type !== 'condition', requiresBrowser: browser, requiredToolExecutions: step.metadata?.mcp_actions || [] });
  const system = buildWorkflowStepPrompt({ plan, step, dryRun, triggerPayload: trigger, previousOutputs: previous,
    instanceId: plan.instance_id, siteId: plan.site_id, retryContext, sandboxTools: sandbox?.tools,
    sandboxEnvironmentKeys: sandbox?.environmentKeys, browserReady: browser && sandbox?.browserReady,
    relationPrompt: workflowRelationPrompt(step, steps), resultContractVersion: version });
  const context = await prepareAssistantContext(plan.instance_id, `Execute step ${step.order}: ${step.title}`, plan.site_id, plan.user_id,
    [...(sandbox?.tools || []), capture.tool], false, system,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'harness', getExecutionRouting(plan.site_id));
  const checkpoint = /^([a-f0-9]{64}):([1-9]\d*)$/.exec(admissionId);
  attachAssistantStepResult(context, capture.getResult, !dryRun && checkpoint ? {
    host:'workflow',workId:plan.id,stepId:step.id,owner:checkpoint[1],generation:Number(checkpoint[2]),assertActive,
  } : undefined);
  context.toolExecutionTracker = tracker;

  let providerAttempt = false;
  let effectAttempt = false;
  const boundary: AssistantExecutionBoundary = {
    singleProviderAttempt: true,
    beforeModel: async () => {
      // The transport normally retries some admission failures. This owner does
      // not authorize a second physical request, even within one executor call.
      if (providerAttempt) throw new Error('Workflow provider attempt already consumed');
      await assertActive();
      providerAttempt = true;
    },
    onModelMessage: async () => {},
    executeTool: async (call, execute) => {
      await assertActive();
      effectAttempt = true;
      // A throw after dispatch must reach the caller as a boundary failure,
      // not a synthesized tool reply offering another execution.
      const reply = await execute();
      if (hasUnknownToolEffect(reply, call.name, call.args)) throw new Error('Unconfirmed workflow tool outcome');
      return reply;
    },
    afterTurn: async () => {},
  };
  Object.assign(context.executionOptions, { plan_id: plan.id, step_id: step.id, executionBoundary: boundary });
  const cursor = capturePlanTurnCursor(before.messages);
  // Vision hydration and some tool processors mutate input objects in place.
  // Keep the prior acknowledged checkpoint intact for a proven predispatch stop.
  await assertActive();
  let turn;
  try {
    // A human may explicitly resume the identical history after a confirmed
    // predispatch denial. Only the new running-CAS version owns a new BYOK key.
    turn = await processAssistantTurn(context, structuredClone(before.messages), { stepId: admissionId });
  } catch (error) {
    // The executor raises this class only for a rejected model response before
    // tool dispatch. A similarly named error in a tool is not a retry permit.
    if (!effectAttempt && !capture.getResult() && tracker.snapshot().length === before.executions.length) {
      if (error instanceof CustomerRoutingError) {
        if (error.code === 'CUSTOMER_CONTEXT_BUDGET_EXCEEDED') return { status: 'plan_context_overflow', payload: before };
        if (error.code === 'CUSTOMER_FUNDING_REQUIRED') return { status: 'credit_exhausted', payload: before };
        if (error.code === 'CUSTOMER_PROVIDER_REJECTED' || error.code === 'CUSTOMER_PROVIDER_TRANSIENT_REJECTED') {
          return { status: 'provider_rejected', payload: before };
        }
        // Unknown routing codes are not proof a request was rejected. Leave
        // ambiguous dispatch/settlement fenced instead of reopening its receipt.
        throw error;
      }
      if (error instanceof Error && error.name === 'ModelResponseRejectedError') return { status: 'provider_rejected', payload: before };
      if (error instanceof Error && error.name === 'UnsettledPlanTurnError') return { status: 'no_progress' };
    }
    throw error;
  }
  if (turn.creditExhausted || turn.planContextOverflow) {
    if (providerAttempt || effectAttempt || tracker.snapshot().length !== before.executions.length || capture.getResult()) return { status: 'reconciliation_required' };
    return { status: turn.creditExhausted ? 'credit_exhausted' : 'plan_context_overflow', payload: before };
  }
  if (turn.interrupted || turn.recoverableFailure || turn.recoveryUnavailable) return { status: 'reconciliation_required' };
  const result = capture.getResult();
  if (turn.resumable === false || !hasFreshPlanTurn(cursor, turn.messages)) {
    return { status: effectAttempt || result || tracker.snapshot().length !== before.executions.length ? 'reconciliation_required' : 'no_progress' };
  }
  const messages = [...turn.messages];
  if (turn.isDone && !result) messages.push({ role: 'user', content:
    'The step has no accepted plan_result. Continue working from the saved observations if work remains. When you reach a terminal outcome, call plan_result with the factual status and structured evidence.' });
  return { status: result ? 'reported' : 'ready', payload: { ...before, messages, executions: tracker.snapshot(),
    turns: before.turns + 1, lastText: turn.text || before.lastText, ...(result && { result }) } };
}