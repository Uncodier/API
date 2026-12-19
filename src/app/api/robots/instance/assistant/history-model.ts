import { resolveOpenRouterModel } from '@/lib/services/ai/openrouter';

/** Resolve once for history budgeting and pin the same model on execution options. */
export function resolveAssistantHistoryModel(profile?: 'instance-assistant') {
  // Gear, scheduled work and other callers share this context but keep the global model.
  const model = profile === 'instance-assistant' ? 'openai/gpt-6.3-astra' : resolveOpenRouterModel();
  return { provider: 'openrouter' as const, model };
}