// Stable preference IDs. Never send the composite ID as a provider effort.
export const askLevels = [
  'low', 'medium', 'high', 'xhigh', 'max',
  'astra-low', 'astra-medium', 'astra-high', 'astra-xhigh', 'astra-max',
] as const;
export type AskLevel = typeof askLevels[number];
export const defaultAskLevel: AskLevel = 'medium';
export const brainModels = ['openai/gpt-6.2-sol', 'openai/gpt-6.3-astra'] as const;

export function isAskLevel(value: unknown): value is AskLevel {
  return askLevels.some(level => level === value);
}

export function askPreset(level: AskLevel) {
  if (!isAskLevel(level)) throw new Error('Invalid Ask level');
  const astra = level.startsWith('astra-');
  return { model: brainModels[astra ? 1 : 0], effort: level.replace(/^astra-/, '') };
}