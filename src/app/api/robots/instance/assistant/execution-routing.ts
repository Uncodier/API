import { InsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { getExecutionRouting, currentAssistantRouting, withExecutionRouting,
  requiresPlatformInferenceCredits, type ExecutionRoutingReference } from '@/lib/services/ai/customer-routing';

/** Shared by discovery and admission. Never expose model IDs or probe a provider. */
export async function askEffortCapability(routing: ExecutionRoutingReference) {
  if (routing.payer === 'customer') {
    const { resolveCustomerDispatch } = await import('@/lib/services/ai/customer-routing');
    const { defaultAskLevel } = await import('@/lib/services/ai/ask-brain');
    const selected = await resolveCustomerDispatch(routing, 'tools', ['tools'], defaultAskLevel);
    return { supported: selected.supportsReasoning === true, brain: !!selected.brain };
  }
  const { isOpenRouterReasoningModel } = await import('@/lib/services/ai/openrouter');
  const { brainModels } = await import('@/lib/services/ai/ask-brain');
  return { supported: brainModels.every(isOpenRouterReasoningModel), brain: true };
}

export async function supportsAskEffort(routing: ExecutionRoutingReference) {
  return (await askEffortCapability(routing)).supported;
}

/** Host-only admission, after site authorization. Disabled rollout must not read new tables. */
export async function admitAssistantRouting(siteId: string): Promise<ExecutionRoutingReference> {
  return getExecutionRouting(siteId) ?? currentAssistantRouting(siteId);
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