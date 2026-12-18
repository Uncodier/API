// A plan definition and its progress are reader-facing. Executor JSON is not:
// in particular a historical step result may contain an entire tool transcript.
export const planReaderColumns = 'id,site_id,instance_id,user_id,agent_id,parent_plan_id,title,description,instructions,expected_output,plan_type,priority,status,steps,steps_total,steps_completed,progress_percentage,started_at,completed_at,updated_at,created_at,completion_reason';

function fields(value: unknown, keys: readonly string[]) {
  const src = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const out: Record<string, string | number | boolean | null> = {};
  for (const key of keys) {
    const x = src[key];
    if (x === null || typeof x === 'string' || typeof x === 'boolean' || typeof x === 'number') out[key] = x;
  }
  return out;
}

const planFields = planReaderColumns.split(',').filter(key => key !== 'steps' && key !== 'completion_reason');
const stepFields = ['id','order','title','description','instructions','expected_output','type','status','started_at','completed_at','role','skill','duration_seconds','retry_count'];
const publicReasons = new Set(['insufficient_credits','interrupted','reconciliation_required']);

export function planReaderView(row: Record<string, unknown>) {
  return {
    ...fields(row, planFields),
    ...(typeof row.completion_reason === 'string' && publicReasons.has(row.completion_reason) && { completion_reason: row.completion_reason }),
    steps: Array.isArray(row.steps) ? row.steps.map(step => fields(step, stepFields)) : [],
  };
}