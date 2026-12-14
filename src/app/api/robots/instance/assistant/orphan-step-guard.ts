import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { OrphanClaim } from '@/app/api/cron/orphan-plans/scope';
import { renewPlanLock } from './plan-lock-renewal';

export async function assertOrphanActive(claim: OrphanClaim, token: string) {
  if (!token || !await renewPlanLock(claim.plan_id, token)) throw new Error('Orphan plan lock lost');
  const { data, error } = await supabaseAdmin.rpc('orphan_plan_claim_active', {
    p_plan_id: claim.plan_id, p_claim_id: claim.claim_id,
  });
  if (error || data !== true) throw new Error('Orphan plan claim inactive');
}
