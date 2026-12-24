import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { parseRecoverySnapshot, type AssistantRecoverySnapshot } from './assistant-recovery-schema';
import { claimPendingWork, finishPendingClaim, isPendingAdmissionBusy, startPendingAssistant } from './pending-work';

const failures = {
  unavailable: [404, 'The pending command is unavailable.'],
  forbidden: [403, 'You do not have permission to send this pending command.'],
  busy: [409, 'This Robot is busy or the addressed turn changed. No other turn or plan will be interrupted.'],
  unconfirmed: [503, 'The send could not be confirmed. Check the queue and the original conversation before taking further action.'],
} as const;
export class PendingSendError extends Error {
  constructor(readonly code: keyof typeof failures) { super(failures[code][1]); }
  get status() { return failures[this.code][0]; }
}

type Scope = { site_id: string; instance_id: string; user_id: string };
type Db = Pick<SupabaseClient, 'from' | 'rpc'>;
const uuid = z.string().uuid();
const busy = () => new PendingSendError('busy');

// A snapshot proves which executor owns this turn. A running status or a log ID alone does not.
function quiescentRevision(details: Record<string, unknown>) {
  if (details.status !== 'running' || details.prompt_source !== 'assistant_route' || details.execution_mode !== 'direct' ||
      ['plan_control_session','instance_node_id','plan_id','step_id','requirement_id','gear_independent_turn','ask_linked_record_ids'].some(k => details[k] != null)) throw busy();
  let snapshot: AssistantRecoverySnapshot;
  try { snapshot = parseRecoverySnapshot(details.assistant_recovery); } catch { throw busy(); }
  const host = snapshot.execution;
  if (snapshot.inFlight || snapshot.inFlightKind || snapshot.requestHandoff || snapshot.respawnCount !== 0 || snapshot.lease_token || snapshot.stepRetry ||
      snapshot.settledRecovery || snapshot.settledTurnPending || snapshot.conversationOnly || snapshot.continuation ||
      snapshot.waitingPlanId || snapshot.retryNotBefore || snapshot.restrictedTurnEvidence || snapshot.uncertainToolEffect || snapshot.interruptionContext ||
      snapshot.toolObservations?.some(o => o.outcome !== 'returned') || host.executionMode !== 'direct' ||
      !['background','interactive'].includes(host.callerSource ?? '') || host.agentType || host.instanceNodeId || host.resumePlanId ||
      host.connectorIdHint || host.userPhone || host.approvedImport || host.toolOverrides || host.customTools.length ||
      host.useSdkTools || (host.expectedResultsAmount ?? 1) !== 1) throw busy();
  return snapshot.revision;
}

async function targetIfSafe(db: Db, scope: Scope, target?: string) {
  // No latest-log fallback. Two active owners cannot be resolved by sending a queue item.
  const { data, error } = await db.from('instance_logs').select('id,user_id')
    .eq('instance_id', scope.instance_id).eq('site_id', scope.site_id).eq('log_type', 'user_action')
    .eq('trusted_user_action', true).eq('details->>status', 'running').limit(2);
  if (error || !Array.isArray(data)) throw new PendingSendError('unconfirmed');
  if (!target && !data.length) return null;
  if (!target || data.length !== 1 || data[0]?.id !== target || data[0]?.user_id !== scope.user_id) throw busy();
  const found = await db.from('instance_logs').select('id,details,command_id,step_id,parent_log_id')
    .eq('id', target).eq('user_id', scope.user_id).eq('site_id', scope.site_id).eq('instance_id', scope.instance_id)
    .eq('log_type','user_action').eq('trusted_user_action', true).eq('details->>status','running').maybeSingle();
  if (found.error) throw new PendingSendError('unconfirmed');
  if (found.data?.id !== target || !found.data.details || found.data.command_id || found.data.step_id || found.data.parent_log_id) throw busy();
  return { id: target, details: found.data.details, revision: quiescentRevision(found.data.details) };
}

/** The client is bound to the same verified bearer used to derive actorId, not the service role. */
export async function sendPendingWorkNow(db: Db, actorId: string, instanceId: string, pendingId: string, target?: string) {
  const parent = await db.from('remote_instances').select('id,site_id,is_archived').eq('id', instanceId).maybeSingle();
  if (parent.error) throw new PendingSendError('unconfirmed');
  if (parent.data?.id !== instanceId || parent.data.is_archived !== false || !uuid.safeParse(parent.data.site_id).success) {
    throw new PendingSendError('unavailable');
  }
  const scope = { site_id: parent.data.site_id as string, instance_id: instanceId, user_id: actorId };
  const [grant, location] = await Promise.all([db.rpc('user_can', { p_site_id: scope.site_id, p_command: 'update' }),
    db.rpc('current_user_has_location_restrictions')]);
  if (grant.error || location.error) throw new PendingSendError('unconfirmed');
  if (grant.data !== true || location.data !== false) throw new PendingSendError('forbidden');
  const match = await db.from('instance_pending_work').select('id,site_id,instance_id,user_id,actor_verified,status')
    .eq('id', pendingId).eq('instance_id', instanceId).eq('site_id', scope.site_id).eq('user_id', actorId)
    .eq('actor_verified', true).eq('status', 'pending').maybeSingle();
  if (match.error) throw new PendingSendError('unconfirmed');
  const row = match.data;
  if (row?.id !== pendingId || row.site_id !== scope.site_id || row.instance_id !== instanceId || row.user_id !== actorId ||
      row.actor_verified !== true || row.status !== 'pending') throw new PendingSendError('unavailable');

  await targetIfSafe(db, scope, target); // Busy/missing/foreign target: leave the queue entry untouched.
  const claimed = await claimPendingWork({ id: pendingId, ...scope }, db);
  if (!claimed) throw new PendingSendError('unavailable');
  let stopAttempted = false, dispatchAttempted = false;
  try {
    const running = await targetIfSafe(db, scope, target);
    if (running) {
      stopAttempted = true;
      const stopped = await db.from('instance_logs').update({ details: { ...running.details, status: 'cancelled' } })
        .eq('id', running.id).eq('site_id', scope.site_id).eq('instance_id', instanceId).eq('user_id', actorId)
        .eq('log_type','user_action').eq('trusted_user_action', true).eq('details->>status','running')
        .eq('details->assistant_recovery->>revision', running.revision).select('id').maybeSingle();
      if (stopped.error) throw new PendingSendError('unconfirmed');
      if (!stopped.data) { stopAttempted = false; throw busy(); } // CAS lost; no cancellation applied.
      if (stopped.data.id !== running.id) throw new PendingSendError('unconfirmed');
      await targetIfSafe(db, scope);
    }
    dispatchAttempted = true;
    await startPendingAssistant(claimed);
    await finishPendingClaim(claimed, 'sent', db);
    return { cancelled_log_id: running?.id ?? null, pending_id: claimed.id };
  } catch (error) {
    // A lost write/Workflow acknowledgement remains claimed. Never turn an uncertain send into a duplicate.
    if (!stopAttempted && (!dispatchAttempted || isPendingAdmissionBusy(error))) await finishPendingClaim(claimed, 'pending', db);
    if (!stopAttempted && isPendingAdmissionBusy(error)) throw busy();
    throw error;
  }
}
