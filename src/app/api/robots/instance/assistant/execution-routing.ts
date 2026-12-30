import { InsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { rolloutEnabled } from '@/lib/integrations/openrouter/types';
import { getExecutionRouting, resolveExecutionRouting, withExecutionRouting,
  requiresPlatformInferenceCredits, type ExecutionRoutingReference } from '@/lib/services/ai/customer-routing';

/** Shared by discovery and admission. Never expose model IDs or probe a provider. */
export async function supportsAskEffort(routing: ExecutionRoutingReference) {
  if (routing.payer === 'customer') {
    const { resolveCustomerDispatch } = await import('@/lib/services/ai/customer-routing');
    const selected = await resolveCustomerDispatch(routing, 'tools', ['tools']);
    return selected.supportsReasoning === true;
  }
  const { isOpenRouterReasoningModel } = await import('@/lib/services/ai/openrouter');
  const { resolveAssistantHistoryModel } = await import('./history-model');
  return isOpenRouterReasoningModel(resolveAssistantHistoryModel('instance-assistant').model);
}

/** Host-only admission, after site authorization. Disabled rollout must not read new tables. */
export async function admitAssistantRouting(siteId: string): Promise<ExecutionRoutingReference> {
  return getExecutionRouting(siteId) ?? (rolloutEnabled()
    ? await resolveExecutionRouting(siteId) : { payer: 'platform', siteId });
}

/** Legacy jobs remain platform-funded; resumes never resolve today's selection. */
export function withAssistantRouting<T>(siteId: string, pinned: ExecutionRoutingReference | undefined,
  operation: () => Promise<T>): Promise<T> {
  return withExecutionRouting(pinned ?? getExecutionRouting(siteId) ?? { payer: 'platform', siteId }, siteId, operation);
}

export function validateAssistantInferenceAdmission(siteId: string, pinned: ExecutionRoutingReference) {
  return withAssistantRouting(siteId, pinned, async () => {
    if (!requiresPlatformInferenceCredits(siteId)) return true;
    const { CreditService } = await import('@/lib/services/billing/CreditService');
    try {
      await CreditService.requireAssistantInferenceCredits(siteId);
      return true;
    } catch (error) {
      if (error instanceof InsufficientCreditsError) return false;
      throw error;
    }
  });
}