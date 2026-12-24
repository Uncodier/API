import { assistantFeature } from '../assistant-features';

const production: NodeJS.ProcessEnv = { NODE_ENV: 'production', VERCEL_ENV: 'production',
  ASSISTANT_LIVE_FEATURES: 'handoff,pending,enrollment,revision' };

test.each(['handoff', 'pending', 'enrollment', 'revision'] as const)('%s requires an exact deployed feature', feature => {
  expect(assistantFeature(feature, production)).toBe(true);
  expect(assistantFeature(feature, { ...production, VERCEL_ENV: 'preview' })).toBe(false);
  expect(assistantFeature(feature, { ...production, NODE_ENV: 'test' })).toBe(false);
  expect(assistantFeature(feature, { ...production, ASSISTANT_LIVE_FEATURES: `no-${feature}` })).toBe(false);
  expect(assistantFeature(feature, { ...production, ASSISTANT_LIVE_FEATURES: undefined })).toBe(false);
});

test('production never uses rehearsal settings', () => {
  expect(assistantFeature('handoff', { ...production, ASSISTANT_LIVE_FEATURES: 'pending',
    REQUIREMENT_HANDOFF_REHEARSAL: '1' })).toBe(false);
});
