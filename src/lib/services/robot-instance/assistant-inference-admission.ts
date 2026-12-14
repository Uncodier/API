import { InsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';

// Proof is bound to one host invocation, never to a serializable name, result
// flag or cause. An unrelated tool's billing check cannot release this turn.
const denied = new WeakMap<object, object>();
export async function checkSiteInferenceAdmission(boundary: object | undefined, check: () => Promise<void>) {
  try { await check(); } catch (error) {
    if (boundary && error instanceof InsufficientCreditsError) denied.set(boundary, error);
    throw error;
  }
}
export function consumeAdmissionDenial(boundary: object, error: unknown, context?: object) {
  if (!error || denied.get(boundary) !== error) return false;
  denied.delete(boundary);
  if (context) denied.set(context, error);
  return true;
}
