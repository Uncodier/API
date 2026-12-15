import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { OrphanClaim } from '@/app/api/cron/orphan-plans/scope';
import { renewPlanLock } from './plan-lock-renewal';

export async function assertOrphanActive(claim: OrphanClaim, token: string) {
  // The authorization RPC uses NOWAIT locks. A false response can mean transient
  // contention or permanent revocation. Retry the check, never the tool, and never
  // treat elapsed time or a previous success as authority for a later operation.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!token || !await renewPlanLock(claim.plan_id, token)) throw new Error('Orphan plan lock lost');
    const { data, error } = await supabaseAdmin.rpc('orphan_plan_claim_active', {
      p_plan_id: claim.plan_id, p_claim_id: claim.claim_id,
    });
    if (!error && data === true) return;
    if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('Orphan plan claim inactive');
}
