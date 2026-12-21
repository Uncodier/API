export const MAX_PROVIDER_RETRY_DELAY_MS = 24 * 60 * 60 * 1000;
export type ProviderRetryDecision = { retryAt: number };
const acceptedFailures = new WeakSet<object>();
/** Preserve host control/error identity without attaching provider data or causes. */
export function markAcceptedInferenceFailure(error: unknown): void {
  if (error && typeof error === 'object') acceptedFailures.add(error);
}

/** An absent deadline is different from one we cannot honor. Even a new
 * contextual inference (not a replay) must respect provider backpressure. */
export function providerRetryAfter(failure: Record<string, any>, now: number): number | null | undefined {
  let deadline = failure.retryNotBefore;
  if (deadline !== undefined && !Number.isFinite(deadline)) return null;
  const headers = failure.headers;
  const header = typeof headers?.get === 'function' ? headers.get('retry-after')
    : headers?.['retry-after'] ?? headers?.['Retry-After'];
  if (header != null) {
    if (typeof header !== 'string') return null;
    const value = header.trim();
    // Date.parse also accepts malformed delays such as '-1' as historical
    // dates. Require HTTP date syntax, not a locale-dependent date guess.
    const parsed = /^\d+(?:\.\d+)?$/.test(value) ? now + Math.ceil(Number(value) * 1000)
      : /^(?:[A-Za-z]{3,9}, .+ GMT|[A-Za-z]{3} [A-Za-z]{3} .+ \d{4})$/.test(value) ? Date.parse(value) : NaN;
    if (!Number.isFinite(parsed)) return null;
    deadline = Math.max(parsed, deadline ?? 0);
  }
  return deadline !== undefined && deadline - now > MAX_PROVIDER_RETRY_DELAY_MS ? null : deadline;
}

/** Admission-only recovery. Never infer replay safety from timeout/reset text. */
export function getProviderRetryDecision(error: unknown, now = Date.now()): ProviderRetryDecision | undefined {
  const chain: Record<string, any>[] = [];
  const seen = new Set<unknown>();
  for (let depth = 0; error && typeof error === 'object'; depth++) {
    if (depth >= 5 || seen.has(error)) return;
    seen.add(error);
    const failure = error as Record<string, any>;
    chain.push(failure);
    error = failure.cause;
  }
  // Check the entire chain before accepting an outer transient status.
  if (chain.some(f => acceptedFailures.has(f) || f.inferenceAccepted || f.generationId || f.generation_id || f.usage ||
    f.error?.generation_id || f.error?.metadata?.generation_id || f.error?.usage ||
    ['OpenRouterBillingError', 'CustomerReceiptError', 'AbortError', 'RecoveryError', 'TimeoutError', 'APIConnectionTimeoutError'].includes(f.name) ||
    ['ETIMEDOUT', 'ECONNRESET', 'UND_ERR_SOCKET', 'ABORT_ERR'].includes(f.code) || [401, 403, 408].includes(f.status ?? f.statusCode))) return;
  // OpenRouter distinguishes a temporary reservation from missing funds.
  // Require both its exact marker and a valid Retry-After on that rejection.
  const root = chain[0];
  const reservation = (root?.status ?? root?.statusCode) === 402;
  if (chain.slice(1).some(f => (f.status ?? f.statusCode) === 402)) return;
  if (reservation && (root.error?.metadata?.limit_source !== 'openrouter_in_flight_budget' ||
      providerRetryAfter({ headers: root.headers }, now) == null)) return;
  const transient = reservation || chain.some(f => [429, 500, 502, 503, 504].includes(f.status ?? f.statusCode) ||
    ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(f.code) ||
    (f.name === 'CustomerRoutingError' && f.code === 'CUSTOMER_PROVIDER_TRANSIENT_REJECTED'));
  if (!transient) return;
  let retryAt = now + 1000;
  for (const failure of chain) {
    const deadline = providerRetryAfter(failure, now);
    if (deadline === null) return;
    if (deadline !== undefined) retryAt = Math.max(retryAt, deadline);
  }
  // Fail closed rather than shorten a provider's requested wait.
  if (!Number.isFinite(retryAt) || retryAt - now > MAX_PROVIDER_RETRY_DELAY_MS) return;
  return { retryAt };
}