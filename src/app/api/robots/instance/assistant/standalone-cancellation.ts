import { supabaseAdmin } from '@/lib/database/supabase-client';
import { isPlanUuid, type OrphanClaim } from '@/app/api/cron/orphan-plans/scope';
import { safePlanReportText } from '@/lib/services/robot-instance/plan-report-text';

export interface StandaloneCancellation {
  planId: string;
  siteId: string;
  instanceId: string;
  userId: string;
  controlActionId?: string;
  summary: string;
}

/** Called only for a settled native report. The model supplies the reason, never
 * the target or authority. The database rechecks the exact execution and role
 * under lock; the generic trustedRunner update is NOT a cancellation authority. */
export async function cancelStandaloneExecution(input: StandaloneCancellation, stepId: string,
  version: string, orphan?: OrphanClaim): Promise<'cancelled' | 'denied'> {
  const { planId, siteId, instanceId, userId, controlActionId } = input;
  if (!orphan && controlActionId === undefined) return 'denied'; // unbound legacy harness
  const executionId = orphan ? orphan.claim_id : controlActionId;
  if (![planId, siteId, instanceId, userId, executionId].every(isPlanUuid) || !stepId.trim() || !version ||
      (orphan && (controlActionId !== undefined || planId !== orphan.plan_id || siteId !== orphan.site_id ||
        instanceId !== orphan.instance_id || userId !== orphan.user_id))) throw new Error('Invalid plan cancellation scope');
  const summary = safePlanReportText(input.summary, 2000, true);
  if (!summary) throw new Error('Missing plan cancellation reason');
  try {
    const { data, error } = await supabaseAdmin.rpc('cancel_assistant_plan_execution', {
      p_plan_id: planId, p_site_id: siteId, p_instance_id: instanceId, p_user_id: userId,
      p_action_id: controlActionId ?? null, p_claim_id: orphan?.claim_id ?? null,
      p_step_id: stepId, p_expected_updated_at: version, p_summary: summary,
    }).abortSignal(AbortSignal.timeout(10_000));
    if (!error && data?.plan_id === planId && data.step_id === stepId && data.execution_id === executionId &&
        (data.outcome === 'cancelled' || data.outcome === 'denied')) return data.outcome;
  } catch { /* Never retry a mutation, nor let a transport failure authorize a fallback pause. */ }
  throw new Error('Plan cancellation not confirmed; reconciliation required');
}