import { supabaseAdmin } from '@/lib/database/supabase-client';
import { isPlanUuid, type OrphanClaim } from '@/app/api/cron/orphan-plans/scope';
import type { cancellationTrace } from './cancellation-trace';

export type CancelInput = { planId: string; siteId: string; instanceId: string; userId: string; controlActionId?: string };
type CancelOutcome = 'cancelled' | 'denied' | 'conflict' | 'unconfirmed';

/** The model supplies only a request. The native host supplies scope and
 * first-turn evidence; the v2 RPC rechecks the exact execution under lock. */
export async function cancelStandaloneExecution(input: CancelInput, step: string, revision: string,
  trace: ReturnType<typeof cancellationTrace> | undefined, check: (() => Promise<void>) | undefined,
  orphan?: OrphanClaim): Promise<CancelOutcome> {
  const { planId, siteId, instanceId, userId, controlActionId } = input;
  const execution = orphan?.claim_id ?? controlActionId;
  if (!check || !step?.trim() || !revision || ![planId, siteId, instanceId, userId, execution].every(isPlanUuid) ||
      (orphan && (controlActionId !== undefined || orphan.plan_id !== planId || orphan.user_id !== userId ||
        orphan.instance_id !== instanceId || orphan.site_id !== siteId))) return 'unconfirmed';
  if (!trace?.verified()) return 'conflict'; // No cancellation dispatched.
  try {
    await check();
    const { data, error } = await supabaseAdmin.rpc('cancel_assistant_plan_execution_v2', {
      p_plan_id: planId, p_site_id: siteId, p_instance_id: instanceId, p_user_id: userId,
      p_action_id: controlActionId ?? null, p_claim_id: orphan?.claim_id ?? null,
      p_step_id: step, p_expected_updated_at: revision,
    }).abortSignal(AbortSignal.timeout(10_000));
    if (!error && data?.execution_id === execution && data.plan_id === planId && data.step_id === step) {
      if (data.outcome === 'cancelled' || data.outcome === 'denied' || data.outcome === 'conflict') return data.outcome;
    }
  } catch { /* A timeout may be post-commit. No retry or fallback mutation. */ }
  return 'unconfirmed';
}