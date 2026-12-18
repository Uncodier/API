import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assertOrphanActive } from '@/app/api/robots/instance/assistant/orphan-step-guard';
import { isPlanUuid, type OrphanClaim } from './scope';

/** Consult the authoritative step, not assistant prose, exception names or a missing timeline log.
 * A delayed writer must win its checkpoint CAS before dispatching a mutation; the next turn
 * independently rechecks both the claim and checkpoint. No reset or new claim is performed. */
export async function inspectOrphanTurn(claim: OrphanClaim, token: string, stepId: string, lastStep: boolean, lostDelivery = false) {
  'use step';
  // The last commit retires the live claim. Its transactionally recorded receipt is
  // evidence of completion only; it grants no capability to run another step.
  if (lastStep) {
    const receipt = await supabaseAdmin.rpc('read_orphan_plan_completion', {
      p_plan_id:claim.plan_id, p_claim_id:claim.claim_id, p_step_id:stepId,
    });
    if (receipt.error || typeof receipt.data !== 'boolean') throw new Error('Orphan completion receipt unavailable');
    if (receipt.data) return 'completed';
  }
  // Cancellation can retire the claim on ANY step. The public step JSON or a
  // failed live-claim check cannot distinguish it from a manual cancellation.
  if (lostDelivery && await witnessedCancellation(claim, stepId)) return 'cancelled';
  await assertOrphanActive(claim, token);
  const { data, error } = await supabaseAdmin.from('instance_plans').select('steps')
    .eq('id', claim.plan_id).eq('site_id', claim.site_id).eq('instance_id', claim.instance_id)
    .eq('user_id', claim.user_id).eq('status', 'in_progress').single();
  if (error || !Array.isArray(data?.steps)) throw new Error('Orphan checkpoint read unavailable');
  const matches = data.steps.filter((step: any) => step?.id === stepId);
  if (matches.length !== 1) return 'unverified';
  const [step] = matches, cp = step.result?.assistant_execution;
  // The final step requires the private terminal receipt above. A nonfinal
  // completion under the live claim must match the host's settled step shape.
  if (step.status === 'completed') return !lastStep && step.result?.assistant_execution === null &&
    typeof step.completed_at === 'string' && step.completed_at && typeof step.actual_output === 'string' && step.actual_output.trim()
    ? 'completed' : 'unverified';
  if (step.status === 'pending' && step.started_at == null && step.completed_at == null && step.result == null &&
      step.actual_output == null && step.error_message == null && (step.retry_count ?? 0) === 0 &&
      (step.artifacts == null || (Array.isArray(step.artifacts) && !step.artifacts.length))) return 'read_safe';
  if (step.status !== 'in_progress' || cp?.version !== 1 || cp.orphan_plan_claim_id !== claim.claim_id) return 'unverified';
  if (cp.resultContractVersion !== 2 || !Array.isArray(cp.messages) || !cp.messages.length ||
      !Number.isSafeInteger(cp.turns) || cp.turns < 0 || cp.awaitingInput || cp.inFlight || cp.billingUnconfirmed || cp.recoveryBudgetExhausted ||
      ['uncertainToolEffect','inFlightSince','lease_token'].some(key => Object.hasOwn(cp, key))) return 'unverified';
  if (cp.state === 'running' && isPlanUuid(cp.effectGateId) && !cp.manualResumeOnly) return 'wait_for_completion';
  if (cp.state !== 'exhausted' || Object.hasOwn(cp, 'effectGateId')) return 'unverified';
  return cp.manualResumeOnly === true ? 'insufficient_credits' : 'read_safe';
}
// Read-only: a transient guard/read failure must not cause an uninspected turn to replay.
inspectOrphanTurn.maxRetries = 2;

async function witnessedCancellation(claim: OrphanClaim, stepId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc('read_orphan_plan_cancellation', {
    p_plan_id: claim.plan_id, p_site_id: claim.site_id, p_instance_id: claim.instance_id,
    p_user_id: claim.user_id, p_claim_id: claim.claim_id, p_step_id: stepId,
  });
  if (error || typeof data !== 'boolean') throw new Error('Orphan cancellation receipt unavailable');
  return data;
}

export async function inspectOrphanCancellation(claim: OrphanClaim, stepId: string) {
  'use step';
  return await witnessedCancellation(claim, stepId) ? 'cancelled' : 'reconciliation_required';
}
inspectOrphanCancellation.maxRetries = 0;
