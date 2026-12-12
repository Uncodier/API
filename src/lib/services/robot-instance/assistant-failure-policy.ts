/** Compatibility for legacy failure writers; new workflows persist scoped pauses. */
export const ASSISTANT_FAILURE_MESSAGE =
  'The assistant was interrupted before it could confirm the result.';

import { getProviderRetryDecision } from '@/lib/services/ai/provider-retry-policy';
export { getProviderRetryDecision } from '@/lib/services/ai/provider-retry-policy';
export const isTransientAssistantFailure = (error: unknown): boolean => Boolean(getProviderRetryDecision(error));