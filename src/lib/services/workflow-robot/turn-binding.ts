import { createHash } from 'node:crypto';
import type { WorkflowTurnPayload } from './turn-checkpoint';

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

// Only inputs to authorization, routing, result validation or inference. Do not
// bind the cursor to the status/updated_at/revision written on each slice.
const definition = ['id','order','type','title','description','instructions','expected_output','success_criteria',
  'validation_rules','skill','role','max_retries','recovery_plan','requires_sandbox','requires_browser',
  'browser_interaction_required','browser_allowed_domains','browser_secret_names','metadata'];

export function workflowTurnBinding(plan: any, step: any, previous: Record<string, unknown>, attempt = step.retry_count ?? 0) {
  const scope = [plan.id, plan.instance_id, plan.site_id, plan.user_id, plan.parent_plan_id,
    plan.metadata.dry_run, plan.metadata.result_contract_version, plan.metadata.trigger_payload, previous,
    Object.fromEntries(definition.map(key => [key, step[key]])), attempt];
  return createHash('sha256').update(canonical(scope)).digest('hex');
}

export function reportedPatch(payload: WorkflowTurnPayload, attempt: number) {
  const result = payload.result!;
  const status = result.status === 'skipped' ? 'cancelled' : result.status;
  return {
    status, completed_at: result.submitted_at,
    actual_output: status !== 'failed' && Object.keys(result.data).length ? JSON.stringify(result.data) : result.summary,
    result: { ...result, turns: payload.turns },
    error_message: status === 'failed' ? result.error!.message : null,
    ...(status === 'failed' && { retry_count: attempt + 1 }),
  };
}

/** A public-write acknowledgement was lost. Recognize only this exact accepted
 * projection (including failure count), not any terminal-looking public step. */
export function hasReportedPatch(step: any, payload: WorkflowTurnPayload, attempt: number) {
  return Object.entries(reportedPatch(payload, attempt)).every(([key, value]) => canonical(step[key]) === canonical(value));
}

export function previousStepOutputs(steps: any[], until: number): Record<string, unknown> {
  const outputs: Record<string, unknown> = {};
  for (const step of steps.slice(0, until)) {
    const result = step.result;
    let output = result?.data ?? step.actual_output ?? null;
    if (!result?.data && typeof output === 'string') { try { output = JSON.parse(output); } catch { /* legacy text */ } }
    outputs[String(step.order)] = { output, summary: result?.summary || step.actual_output || '', status: result?.status || step.status,
      evidence: Array.isArray(result?.evidence) ? result.evidence : [], title: step.title,
      ...(step.error_message && { error: step.error_message }) };
    outputs[`step_${step.order}`] = output;
  }
  return outputs;
}