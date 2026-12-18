import { APIError } from 'openai/error';
import { CustomerRoutingError } from '@/lib/services/ai/customer-routing';
import { getProviderRetryDecision } from '@/lib/services/ai/provider-retry-policy';
import { AssistantExecutionBoundaryError } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { OrphanCheckpointError, type OrphanTurnFeedback } from './scope';

/** Do not serialize provider responses, tenant data, stack traces or headers into a workflow or prompt. */
export function orphanTurnFailure(error: unknown): {
  failure: OrphanTurnFeedback['failure']; retryNotBefore?: number; stop?: 'interrupted' | 'reconciliation_required';
} {
  if (error instanceof Error && ['ModelResponseRejectedError','UnsettledPlanTurnError'].includes(error.name)) {
    return { failure:'provider_unavailable', stop:'interrupted' };
  }
  if (error instanceof AssistantExecutionBoundaryError) return { failure:'execution_boundary' };
  if (error instanceof OrphanCheckpointError) return { failure:'checkpoint_unavailable' };
  if (error instanceof CustomerRoutingError || error instanceof APIError) {
    const retry = getProviderRetryDecision(error);
    if (retry) return { failure:'provider_unavailable', retryNotBefore:retry.retryAt };
    // Rejected access / invalid configuration is not an invitation to try another provider.
    return { failure:'provider_unavailable', stop:'interrupted' };
  }
  return { failure:'turn_interrupted' };
}
