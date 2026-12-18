/** Out-of-band host policy. Model arguments cannot grant executor authority. */
export type PlanAuthoringPolicy = { definitionOnly?: boolean; actorId?: string; enrolledAction?: string; birthAction?: string };

const definitionFields = new Set(['id', 'order', 'title', 'description', 'instructions', 'type', 'expected_output',
  'success_criteria', 'validation_rules', 'role', 'skill', 'requires_sandbox', 'requires_browser',
  'browser_interaction_required', 'browser_allowed_domains', 'browser_secret_names', 'test_command',
  'protected_routes', 'validation_targets']);
type Step = { id?: string; order?: number; status?: string; result?: { assistant_execution?: unknown } | null };

export function requireEditableDefinition(plan: { status: string; metadata?: Record<string, unknown> | null; steps?: Step[] | null },
  changes: { status?: unknown; progress_percentage?: unknown; steps?: Step[] }) {
  if (!['pending','paused','in_progress','active'].includes(plan.status) || plan.metadata?.requirement_id ||
      plan.metadata?.workflow_template || plan.metadata?.workflow_run || !Array.isArray(plan.steps ?? []) ||
      changes.status !== undefined || changes.progress_percentage !== undefined) {
    throw new Error('Only an open standalone plan definition can be edited here. Use the native plan controls for lifecycle changes.');
  }
  for (const patch of changes.steps ?? []) {
    if (Object.keys(patch).some(key => !definitionFields.has(key))) {
      throw new Error('Plan authoring cannot set step execution state, progress, results or checkpoints.');
    }
    const matches = (plan.steps ?? []).filter(step => (patch.id !== undefined && patch.id === step.id) ||
      (patch.order !== undefined && patch.order === step.order));
    if (matches.length > 1 || matches.some(step => step.status !== 'pending' || step.result?.assistant_execution ||
      (patch.id !== undefined && step.id !== patch.id))) {
      throw new Error('Only an unstarted, unambiguous step definition can be changed.');
    }
  }
}