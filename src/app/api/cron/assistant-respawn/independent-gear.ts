import { supabaseAdmin } from '@/lib/database/supabase-client';
import { spawnSilentContinueWorkflow } from '@/lib/services/robot-instance/assistant-respawn';
import { IN_FLIGHT_STALL_MS, MAX_RESPAWNS } from '@/lib/services/robot-instance/assistant-respawn-policy';
import { pauseStalledTurn } from './stalled-turn';

export const INDEPENDENT_GEAR_SCAN_LIMIT = 100;

/** Authenticated cron only. The recovery claim revalidates scope and ownership. */
export async function recoverIndependentGearActions(nowMs: number) {
  const staleAt = new Date(nowMs - IN_FLIGHT_STALL_MS).toISOString();
  const dayAgo = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const path = 'details->assistant_recovery->';
  const { data, error } = await supabaseAdmin.from('instance_logs')
    .select(`id,instance_id,site_id,user_id,revision:${path}>revision,settled:${path}>settledRecovery,pending:${path}settledTurnPending,in_flight:${path}inFlight`)
    .eq('log_type', 'user_action').eq('trusted_user_action', true)
    .eq('details->>status', 'running').eq('details->gear_independent_turn', true)
    .eq('details->assistant_recovery->execution->>agentType', 'gear')
    .eq('details->assistant_recovery->execution->>executionMode', 'direct')
    // Filter before the cap so known unclaimable/healthy older rows cannot
    // monopolize the bounded scan. Use the conservative in-flight age for both.
    .or(`${path}respawnCount.lt.${MAX_RESPAWNS},${path}>settledRecovery.eq.evidence_only,${path}>settledTurnPending.eq.true,and(${path}>settledRecovery.eq.context,${path}>inFlightKind.eq.turn)`)
    .is('details->assistant_recovery->>lease_token', null)
    .is('details->assistant_recovery->execution->>instanceNodeId', null)
    .is('details->assistant_recovery->execution->>connectorIdHint', null)
    .or('details->assistant_recovery->execution->>catalogUserSession.is.null,details->assistant_recovery->execution->>catalogUserSession.eq.false')
    .lte('details->assistant_recovery->>lastActivityAt', staleAt)
    .or(`${path}>retryNotBefore.is.null,${path}>retryNotBefore.lte.${staleAt}`)
    .or(`created_at.gte.${dayAgo},${path}>retryNotBefore.gte.${dayAgo},${path}>lastActivityAt.gte.${dayAgo}`)
    .order('created_at', { ascending: true }).order('id', { ascending: true })
    .limit(INDEPENDENT_GEAR_SCAN_LIMIT);
  if (error) throw new Error('Independent Gear recovery lookup failed');
  const results: Array<{ instance_id: string; user_message_log_id: string; status: string }> = [];
  for (const action of data || []) {
    if (!action.id || !action.instance_id || !action.site_id || !action.user_id) continue;
    let status = 'skipped_unsafe_checkpoint';
    // The scan is a prefilter. Only the claim reads the protected transcript,
    // validates liveness and CASes the exact revision selected here.
    if (typeof action.revision === 'string' && action.revision.length > 0) {
      try {
        if (action.settled === 'evidence_only' || (action.settled === 'context' && (action.pending === true || action.in_flight === true))) {
          status = await pauseStalledTurn(action.instance_id, action);
        } else {
          const spawned = await spawnSilentContinueWorkflow({
            instanceId: action.instance_id, siteId: action.site_id, userId: action.user_id,
            userMessageLogId: action.id,
          }, { allowStaleInFlight: true, expectedRevision: action.revision });
          if (spawned) status = 'respawned';
        }
      } catch { status = 'recovery_check_failed'; }
    }
    results.push({ instance_id: action.instance_id, user_message_log_id: action.id, status });
  }
  return results;
}
