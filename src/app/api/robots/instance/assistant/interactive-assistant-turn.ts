import { getStepMetadata, RetryableError } from 'workflow';
import { claimAssistantTurnDispatch, consumeAssistantStepRetry, permitAssistantStepRetry } from '@/lib/services/robot-instance/assistant-recovery';
import { PROVIDER_RETRY_OFFSETS_MS, RecoveryError, type AssistantProviderRetry, type RecoveryErrorCode } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { processAssistantTurn as processTurn } from './assistant-turn-core';
import { classifySettledTurnFailure, nextProviderRetry } from './assistant-turn-retry';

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
export async function processInteractiveAssistantTurn(context: Parameters<typeof processTurn>[0], messages: Parameters<typeof processTurn>[1],
  deferredPermitStepId?: string, deferredAttempt = 1) {
  'use step';
  const scope = context.recoveryScope;
  if (!scope) return unavailable('missing');
  // Never assume a missing attempt number means first delivery. The SDK also
  // redelivers after process death/lost results, with no caught failure at all.
  let metadata: ReturnType<typeof getStepMetadata>;
  try { metadata = getStepMetadata(); }
  catch { return unavailable('in_flight'); }
  if (!metadata?.stepId || !Number.isSafeInteger(metadata.attempt) || metadata.attempt < 1 ||
      !Number.isSafeInteger(deferredAttempt) || deferredAttempt < 1) return unavailable('in_flight');
  const { attempt, stepId } = metadata;
  const retryEligible = !context.settledRecovery && !context.instanceNodeId && (context.expectedResultsAmount ?? 1) === 1 &&
    !context.executionOptions.plan_id && !context.executionOptions.step_id;

  const permitId = deferredPermitStepId ?? stepId;
  const ordinal = attempt - 1 + (deferredPermitStepId === undefined ? 0 : deferredAttempt);
  if (ordinal > PROVIDER_RETRY_OFFSETS_MS.length) return unavailable('in_flight');
  let previous: AssistantProviderRetry | undefined;
  if (ordinal === 0 && scope.turnId) {
    try { await claimAssistantTurnDispatch(scope); }
    catch (error) { return permitFailure(error); }
  }
  if (ordinal > 0) {
    // Only a confirmed, settled, pre-effect failure of THIS step can authorize
    // re-entry. Consume the one-shot permit before even rebuilding the router.
    if (!retryEligible) return unavailable('in_flight');
    try {
      const permit = await consumeAssistantStepRetry(scope, permitId, ordinal);
      if (typeof permit === 'object' && 'waitUntil' in permit) {
        return { deferredStepRetry: { stepId: permitId, attempt: ordinal, retryAt: permit.waitUntil }, isDone: false, text: '' };
      }
      if (permit === 'unavailable') return unavailable('in_flight');
      if (permit !== 'consumed') previous = permit.provider;
    }
    catch (error) { return permitFailure(error); }
  }

  let retryAt: number;
  let explanationOnly = previous?.explanationOnly;
  try {
    // Identical durable inputs, same admitted run. The core rechecks scope,
    // payer/credits, bindings and private authorizations on every invocation.
    const result = await processTurn(context, messages, ordinal ? { stepId: permitId,
      ...(previous && { attempt: ordinal }), ...(explanationOnly && { explanationOnly }) } : undefined);
    if (typeof result.explanationRetryAt !== 'number') return result;
    explanationOnly = true;
    retryAt = result.explanationRetryAt;
  } catch (error) {
    const decision = classifySettledTurnFailure(error, scope.generation ?? 0);
    if (decision.kind === 'stop') return unavailable(decision.code);
    if (decision.kind === 'credits') return { creditExhausted: true, isDone: false, text: '' };
    if (explanationOnly) return unavailable('provider_unavailable');
    if (decision.kind === 'retry' && retryEligible && !decision.provider && !ordinal) {
      let permitted: boolean;
      try { permitted = await permitAssistantStepRetry(scope, stepId, decision.retryAt); }
      catch (error) { return permitFailure(error); }
      if (permitted) throw new RetryableError('Assistant admission temporarily unavailable', { retryAfter: new Date(decision.retryAt) });
    }
    if (decision.kind !== 'retry' || !decision.provider || !retryEligible || (ordinal && !previous)) {
      // Neither an ambiguous outcome nor a spent binding permit authorizes replay.
      return { interrupted: true, ...(decision.retryAt !== undefined && { retryNotBefore: decision.retryAt }), isDone: false, text: '' };
    }
    retryAt = decision.retryAt;
  }

  if (!retryEligible || (ordinal && !previous)) return unavailable('provider_unavailable');
  const next = nextProviderRetry(retryAt, previous);
  if (!next) return unavailable('provider_unavailable');
  const { deadline, ...window } = next;
  let permitted: boolean;
  try {
    permitted = await permitAssistantStepRetry(scope, permitId, deadline,
      { ...window, ...(explanationOnly && { explanationOnly }) });
  } catch (error) { return permitFailure(error); }
  if (!permitted) return explanationOnly ? unavailable('provider_unavailable')
    : { interrupted: true, retryNotBefore: retryAt, isDone: false, text: '' };
  throw new RetryableError('Assistant admission temporarily unavailable', { retryAfter: new Date(deadline) });
}
processInteractiveAssistantTurn.maxRetries = PROVIDER_RETRY_OFFSETS_MS.length;