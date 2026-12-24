type Feature = 'handoff' | 'pending' | 'enrollment' | 'revision';
const rehearsal: Record<Feature, string> = {
  handoff: 'REQUIREMENT_HANDOFF_REHEARSAL',
  pending: 'ASSISTANT_PENDING_REHEARSAL',
  enrollment: 'ASSISTANT_ENROLLMENT_REHEARSAL',
  revision: 'ASSISTANT_REVISION_REHEARSAL',
};

/** Server-controlled deployment scope only. Never read feature switches from a request. */
export function assistantFeature(feature: Feature, env: NodeJS.ProcessEnv): boolean {
  if (env.NODE_ENV === 'test') return env[rehearsal[feature]] === '1';
  if (env.NODE_ENV !== 'production' || env.VERCEL_ENV !== 'production') return false;
  return (env.ASSISTANT_LIVE_FEATURES ?? '').split(',').some(name => name.trim() === feature);
}
