import { supabaseAdmin } from '@/lib/database/supabase-client';
import { getPlanRouting } from '@/lib/services/workflow-robot/plan-routing';
import { prepareAssistantContext } from '@/app/api/robots/instance/assistant/assistant-context';
import { assertOrphanActive } from '@/app/api/robots/instance/assistant/orphan-step-guard';
import { executePlanStep } from '@/app/api/robots/instance/assistant/plan-steps';
import type { AssistantContext } from '@/app/api/robots/instance/assistant/types';
import { orphanTurnFailure } from './turn-failure';
import { isPlanUuid, readClaim, type OrphanClaim, type OrphanTurnFeedback } from './scope';

export async function claimOrphan(planId: string) {
  'use step';
  if (!isPlanUuid(planId)) throw new Error('Invalid orphan plan target');
  const { data, error } = await supabaseAdmin.rpc('claim_ready_orphan_plan', { p_plan_id: planId });
  if (error) throw new Error('Orphan plan claim unconfirmed');
  return data === null ? null : readClaim(data, planId);
}
claimOrphan.maxRetries = 0;

export async function prepareOrphan(claim: OrphanClaim, token: string) {
  'use step';
  await assertOrphanActive(claim, token);
  const { data: plan, error } = await supabaseAdmin.from('instance_plans').select('title,instructions,description,expected_output,steps,updated_at')
    .eq('id', claim.plan_id).eq('instance_id', claim.instance_id).eq('site_id', claim.site_id).eq('user_id', claim.user_id)
    .eq('status', 'in_progress').single();
  if (error || !plan?.updated_at || !Array.isArray(plan.steps) || !plan.steps.length ||
      plan.steps.some((s: any) => !s || typeof s.id !== 'string' || !s.id || !Number.isInteger(s.order) || s.status !== 'pending') ||
      new Set(plan.steps.map((s: any) => s.id)).size !== plan.steps.length) throw new Error('Invalid orphan plan definition');
  const instruction = [plan.title, plan.instructions, plan.description, plan.expected_output].filter(Boolean).join('\n');
  const routing = await getPlanRouting(claim.plan_id, claim.site_id);
  const context = await prepareAssistantContext(claim.instance_id, instruction, claim.site_id, claim.user_id, [], false,
    undefined, undefined, undefined, undefined, 1, undefined, undefined, undefined, undefined, undefined, 'harness', routing, claim.plan_id);
  return { context, stepIds: plan.steps.slice().sort((a: any, b: any) => a.order - b.order).map((s: any) => s.id as string) as string[] };
}

prepareOrphan.maxRetries = 0;

/** Keep messages in the acknowledged DB checkpoint, not in workflow control data. */
export async function orphanTurn(context: AssistantContext, claim: OrphanClaim, token: string, stepId: string,
  // Retain the argument position for serialized steps; the old flag grants no authority to stop work.
  _legacyReportingFlag?: false | 'step' | 'workflow', feedback?: OrphanTurnFeedback) {
  'use step';
  try {
    const result = await executePlanStep(context, { id: claim.plan_id }, { id: stepId }, undefined, token, claim, undefined, feedback);
    return result.executionStatus;
  } catch (error) {
    return orphanTurnFailure(error);
  }
}
orphanTurn.maxRetries = 0;

export type PauseReason = 'interrupted' | 'insufficient_credits' | 'reconciliation_required';
/** This stop is retryable. A retired token is a no-op,
 * not evidence that our requested stop committed. Never replay the turn. */
export async function pauseOrphan(claim: OrphanClaim, reason: PauseReason) {
  'use step';
  const { data, error } = await supabaseAdmin.rpc('pause_orphan_plan', {
    p_plan_id: claim.plan_id, p_claim_id: claim.claim_id, p_reason: reason,
  });
  if (error || typeof data !== 'boolean') throw new Error('Orphan pause unconfirmed', { cause: error });
  return data;
}
pauseOrphan.maxRetries = 3;
