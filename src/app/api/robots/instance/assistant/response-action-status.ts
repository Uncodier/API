import { supabaseAdmin } from '@/lib/database/supabase-client';
import { isInterruptedPauseReason, type InterruptedPauseReason } from './interrupted-pause-policy';

export type ResponseActor = { siteId: string; userId: string | null; requestId?: string };
type ActionStatus = { status: 'completed' | 'unconfirmed' } |
  { status: 'paused'; reason?: InterruptedPauseReason | 'checkpoint_rejected' };

/** Read only the original admitted action, never the latest log or another turn's output. */
export async function readResponseActionStatus(actor: ResponseActor | undefined, instanceId: string,
  userLogId: string, signal: AbortSignal): Promise<ActionStatus> {
  if (actor?.userId && actor.siteId && instanceId && userLogId && !signal.aborted) {
    try {
      let query = supabaseAdmin.from('instance_logs')
        .select('status:details->>status,reason:details->>recovery_pause_reason')
        .eq('id', userLogId).eq('instance_id', instanceId).eq('site_id', actor.siteId).eq('user_id', actor.userId)
        .eq('log_type', 'user_action').eq('trusted_user_action', true).eq('details->>prompt_source', 'assistant_route');
      if (actor.requestId) query = query.eq('details->>request_id', actor.requestId);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
      const { data, error } = await query.abortSignal(deadline).maybeSingle();
      if (error || deadline.aborted) return { status: 'unconfirmed' };
      if (data?.status === 'completed') return { status: 'completed' };
      if (data?.status === 'paused') {
        return { status: 'paused', ...(isInterruptedPauseReason(data.reason) || data.reason === 'checkpoint_rejected'
          ? { reason: data.reason } : {}) };
      }
    } catch { /* A missing or unreadable checkpoint says nothing about the work. */ }
  }
  return { status: 'unconfirmed' };
}