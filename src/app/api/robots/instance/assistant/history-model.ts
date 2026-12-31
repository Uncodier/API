import { resolveOpenRouterModel } from '@/lib/services/ai/openrouter';
import { askPreset, brainModels, type AskLevel } from '@/lib/services/ai/ask-brain';

/** Resolve once for history budgeting and pin the same model on execution options. */
export function resolveAssistantHistoryModel(profile?: 'instance-assistant', level?: AskLevel) {
  // Gear, scheduled work and other callers share this context but keep the global model.
  const model = profile !== 'instance-assistant' ? resolveOpenRouterModel()
    : level ? askPreset(level).model : brainModels[1]; // Non-Ask and legacy executions.
  return { provider: 'openrouter' as const, model };
}