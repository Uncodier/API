import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assertOrphanActive } from '@/app/api/robots/instance/assistant/orphan-step-guard';
import type { OrphanClaim } from './scope';

/** Consult the authoritative step, not assistant prose, exception names or a missing timeline log.
 * A delayed writer must win its checkpoint CAS before dispatching a mutation; the next turn
 * independently rechecks both the claim and checkpoint. No reset or new claim is performed. */
export async function inspectOrphanTurn(claim: OrphanClaim, token: string, stepId: string, lastStep: boolean) {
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
  await assertOrphanActive(claim, token);
  const { data, error } = await supabaseAdmin.from('instance_plans').select('steps')
    .eq('id', claim.plan_id).eq('site_id', claim.site_id).eq('instance_id', claim.instance_id)
    .eq('user_id', claim.user_id).eq('status', 'in_progress').single();
  if (error || !Array.isArray(data?.steps)) throw new Error('Orphan checkpoint read unavailable');
  const matches = data.steps.filter((step: any) => step?.id === stepId);
  if (matches.length !== 1) return 'unverified';
  const [step] = matches, cp = step.result?.assistant_execution;
  if (step.status === 'completed') return 'completed';
  if (step.status === 'pending' && step.started_at == null && step.completed_at == null && step.result == null &&
      step.actual_output == null && step.error_message == null && (step.retry_count ?? 0) === 0 &&
      (step.artifacts == null || (Array.isArray(step.artifacts) && !step.artifacts.length))) return 'read_safe';
  if (step.status !== 'in_progress' || cp?.version !== 1 || cp.orphan_plan_claim_id !== claim.claim_id) return 'unverified';
  if (cp.state === 'running') return 'effect_unconfirmed';
  if (cp.state !== 'exhausted' || cp.resultContractVersion !== 2 || !Array.isArray(cp.messages) || !cp.messages.length ||
      !Number.isSafeInteger(cp.turns) || cp.turns < 0 || cp.awaitingInput || cp.inFlight || cp.billingUnconfirmed || cp.recoveryBudgetExhausted ||
      ['uncertainToolEffect','inFlightSince','lease_token'].some(key => Object.hasOwn(cp, key))) return 'unverified';
  return cp.manualResumeOnly === true ? 'insufficient_credits' : 'read_safe';
}
// Read-only: a transient guard/read failure must not cause an uninspected turn to replay.
inspectOrphanTurn.maxRetries = 2;
