import { getStepMetadata, RetryableError } from 'workflow';
import { consumeAssistantStepRetry, permitAssistantStepRetry } from '@/lib/services/robot-instance/assistant-recovery';
import { RecoveryError, type RecoveryErrorCode } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { processAssistantTurn as processTurn } from './assistant-turn-core';
import { classifySettledTurnFailure } from './assistant-turn-retry';

function unavailable(recoveryCode: RecoveryErrorCode | 'provider_unavailable') {
  return { recoveryUnavailable: true, recoveryCode, isDone: false, text: '' } as const;
}

function permitFailure(error: unknown) {
  // An indeterminate permit write/consume is unlike a settled core outage:
  // another delivery may still own this turn. Don't start contextual recovery.
  return unavailable(error instanceof RecoveryError && error.code !== 'storage_unavailable' ? error.code : 'in_flight');
}

/** Only runAssistantWorkflow uses this boundary. Nested plan/requirement hosts
 * have their own reconciliation and never opt in to SDK turn retries. */
export async function processInteractiveAssistantTurn(context: Parameters<typeof processTurn>[0], messages: Parameters<typeof processTurn>[1], deferredPermitStepId?: string) {
  'use step';
  const scope = context.recoveryScope;
  if (!scope) return unavailable('missing');
  // Never assume a missing attempt number means first delivery. The SDK also
  // redelivers after process death/lost results, with no caught failure at all.
  let metadata: ReturnType<typeof getStepMetadata>;
  try { metadata = getStepMetadata(); }
  catch { return unavailable('in_flight'); }
  if (!metadata?.stepId || ![1, 2].includes(metadata.attempt)) return unavailable('in_flight');
  const { attempt, stepId } = metadata;
  const retryEligible = !context.settledRecovery && !context.instanceNodeId && (context.expectedResultsAmount ?? 1) === 1 &&
    !context.executionOptions.plan_id && !context.executionOptions.step_id;

  const permitId = deferredPermitStepId ?? (attempt === 2 ? stepId : undefined);
  if (permitId !== undefined) {
    // Only a confirmed, settled, pre-effect failure of THIS step can authorize
    // re-entry. Consume the one-shot permit before even rebuilding the router.
    if (!retryEligible) return unavailable('in_flight');
    try {
      const permit = await consumeAssistantStepRetry(scope, permitId);
      if (typeof permit === 'object') return { deferredStepRetry: { stepId: permitId, retryAt: permit.waitUntil }, isDone: false, text: '' };
      if (permit !== 'consumed') return unavailable('in_flight');
    }
    catch (error) { return permitFailure(error); }
  }

  try {
    // Identical durable inputs, same admitted run. The core rechecks scope,
    // payer/credits, bindings and private authorizations on every invocation.
    return await processTurn(context, messages, permitId !== undefined ? { stepId: permitId } : undefined);
  } catch (error) {
    const decision = classifySettledTurnFailure(error, scope.generation ?? 0);
    if (decision.kind === 'stop') return unavailable(decision.code);
    if (decision.kind === 'credits') return { creditExhausted: true, isDone: false, text: '' };
    if (decision.kind === 'retry' && retryEligible && permitId === undefined) {
      let permitted: boolean;
      try { permitted = await permitAssistantStepRetry(scope, stepId, decision.retryAt); }
      catch (error) { return permitFailure(error); }
      if (permitted) throw new RetryableError('Assistant admission temporarily unavailable', { retryAfter: new Date(decision.retryAt) });
    }
    // Data, not a generic thrown error (which Workflow would retry). This is
    // NOT permission to rerun these inputs: the caller must reconcile evidence.
    return { interrupted: true, ...(decision.retryAt !== undefined && { retryNotBefore: decision.retryAt }), isDone: false, text: '' };
  }
}
processInteractiveAssistantTurn.maxRetries = 1;