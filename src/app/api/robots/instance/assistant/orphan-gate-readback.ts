import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { OrphanClaim } from '@/app/api/cron/orphan-plans/scope';
import { fingerprint } from './orphan-effect-receipt';

/** Only called by the original gate writer, while the native tool is still
 * awaiting beforeEffect. Reading a running checkpoint from a later turn must
 * NEVER grant that turn permission to dispatch the tool. */
export async function readBackOrphanGate(claim: OrphanClaim, stepId: string, gateId: string,
  expected: any, previousRevision: string) {
  if (expected?.effectGateId !== gateId || expected.orphan_plan_claim_id !== claim.claim_id || expected.state !== 'running') return;
  const { data, error } = await supabaseAdmin.from('instance_plans').select('steps,updated_at')
    .eq('id', claim.plan_id).eq('site_id', claim.site_id).eq('instance_id', claim.instance_id)
    .eq('user_id', claim.user_id).eq('status', 'in_progress').abortSignal(AbortSignal.timeout(3000)).single();
  if (error || typeof data?.updated_at !== 'string' || !data.updated_at || data.updated_at === previousRevision || !Array.isArray(data.steps)) return;
  const matches = data.steps.filter((s: any) => s?.id === stepId);
  if (matches.length !== 1 || matches[0].status !== 'in_progress') return;
  const cp = matches[0].result?.assistant_execution;
  if (cp?.effectGateId === gateId && fingerprint(cp) === fingerprint(expected)) return data.updated_at as string;
}