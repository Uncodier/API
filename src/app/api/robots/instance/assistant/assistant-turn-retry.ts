import { APIConnectionTimeoutError, APIError, APIUserAbortError } from 'openai/error';
import { ConnectorError } from '@/lib/connectors/types';
import { OpenRouterError } from '@/lib/integrations/openrouter/types';
import { CustomerRoutingError } from '@/lib/services/ai/customer-routing';
import { getProviderRetryDecision, providerRetryAfter } from '@/lib/services/ai/provider-retry-policy';
import { isInsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { PROVIDER_RETRY_OFFSETS_MS, RecoveryError, type AssistantProviderRetry, type RecoveryErrorCode } from '@/lib/services/robot-instance/assistant-recovery-schema';

/** Skip missed slots rather than extending the window by the duration of each
 * call. A longer provider wait wins, including for the last admission. */
export function nextProviderRetry(retryAt: number, previous?: AssistantProviderRetry, now = Date.now()) {
  const startedAt = previous?.startedAt ?? now;
  const attempt = (previous?.attempt ?? 0) + 1;
  const offset = PROVIDER_RETRY_OFFSETS_MS.find((ms, index) => index >= attempt - 1 && startedAt + ms > now);
  if (offset) return { startedAt, attempt, deadline: Math.max(startedAt + offset, retryAt) };
}

/** Only raised by the initial read-only binding lookup, never its tool-time recheck. */
export class TransientBindingPreflightError extends Error {
  constructor() { super('Requirement file environment is unavailable'); }
}

export function settledTurnRetry(error: unknown, generation: number) {
  if (error instanceof TransientBindingPreflightError) return generation === 0 ? { retryAt: Date.now() + 1000 } : undefined;
  // A 503 from arbitrary application code is not evidence of provider rejection.
  if (!(error instanceof APIError || (error instanceof CustomerRoutingError &&
      error.code === 'CUSTOMER_PROVIDER_TRANSIENT_REJECTED'))) return;
  return getProviderRetryDecision(error);
}

type FailureDecision = { kind: 'retry'; retryAt: number; provider: boolean } | { kind: 'interrupted'; retryAt?: number } |
  { kind: 'credits' } | { kind: 'stop'; code: RecoveryErrorCode | 'provider_unavailable' };

/** Never transport an exception body, headers, customer routing details or
 * private evidence. Separate authorization to replay from the deadline that
 * applies to any new inference, including a contextual continuation. */
export function classifySettledTurnFailure(error: unknown, generation: number): FailureDecision {
  const providerStop = { kind: 'stop', code: 'provider_unavailable' } as const;
  let retryAt: number | undefined;
  let ambiguous = false;
  const seen = new Set<object>();
  const now = Date.now();
  try {
    for (let part = error; part && typeof part === 'object'; part = (part as Error).cause) {
      if (seen.has(part) || seen.size >= 8) return providerStop;
      seen.add(part);
      const failure = part as Record<string, any>;
      if (part instanceof RecoveryError) return { kind: 'stop', code: part.code };
      if (part instanceof ConnectorError && [401, 403].includes(part.status)) {
        return { kind: 'stop', code: 'private_context_unavailable' };
      }
      if (part instanceof APIUserAbortError || failure.name === 'AbortError' || failure.code === 'ABORT_ERR') {
        return { kind: 'stop', code: 'inactive' };
      }
      if (['OpenRouterBillingError', 'CustomerReceiptError'].includes(failure.name) || part instanceof OpenRouterError ||
          (part instanceof CustomerRoutingError && part.code !== 'CUSTOMER_PROVIDER_TRANSIENT_REJECTED') ||
          (part instanceof APIError && ([401, 403].includes(part.status ?? 0) || (part.status === 402 && part !== error)))) return providerStop;
      if (part instanceof APIConnectionTimeoutError) ambiguous = true;
      const deadline = providerRetryAfter(failure, now);
      if (deadline === null) return providerStop;
      if (deadline !== undefined) retryAt = Math.max(deadline, retryAt ?? 0);
    }
    if (isInsufficientCreditsError(error)) return { kind: 'credits' };
    const retry = !ambiguous && settledTurnRetry(error, generation);
    if (retry) return { kind: 'retry', retryAt: retry.retryAt, provider: !(error instanceof TransientBindingPreflightError) };
    if (error instanceof APIError && error.status === 402) return providerStop;
    return { kind: 'interrupted', ...(retryAt !== undefined && { retryAt }) };
  } catch {
    // Malformed provider errors (throwing getters, e.g.) prove nothing about
    // admission or deadlines. Do not allow an exception to drive an SDK retry.
    return providerStop;
  }
}
