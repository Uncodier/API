import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { isIndependentGearAction } from '@/lib/services/robot-instance/gear-action-policy';

/** Delivery follows its admitted action, not whichever channel spoke last. */
export async function canDeliverGearResponse(siteId: string, scope?: AssistantRecoveryScope): Promise<boolean> {
  // Omission supports already queued legacy workflows and the unregistered lobby.
  if (scope === undefined) return true;
  if (!scope || scope.siteId !== siteId ||
      [scope.instanceId, scope.siteId, scope.userId, scope.userMessageLogId]
        .some(value => typeof value !== 'string' || !value.trim() || value.length > 200) ||
      (scope.generation !== undefined && (!Number.isSafeInteger(scope.generation) || scope.generation < 0))) return false;
  try {
    const { data, error } = await supabaseAdmin.from('instance_logs')
      .select('id,instance_id,site_id,user_id,log_type,trusted_user_action,details')
      .eq('instance_id', scope.instanceId).eq('site_id', scope.siteId)
      .eq('log_type', 'user_action').eq('trusted_user_action', true)
      .eq('id', scope.userMessageLogId).eq('user_id', scope.userId).maybeSingle();
    if (error || !data || data.id !== scope.userMessageLogId || data.user_id !== scope.userId ||
        data.instance_id !== scope.instanceId || data.site_id !== scope.siteId ||
        data.log_type !== 'user_action' || data.trusted_user_action !== true ||
        !['running', 'completed'].includes(data.details?.status)) return false;
    const recovery = data.details.assistant_recovery;
    // The policy also verifies the protected snapshot belongs to the Gear direct host.
    if (!isIndependentGearAction(data.details)) {
      // Legacy actions retain latest-message supersession across all members.
      const latest = await supabaseAdmin.from('instance_logs').select('id')
        .eq('instance_id', scope.instanceId).eq('site_id', scope.siteId)
        .eq('log_type', 'user_action').eq('trusted_user_action', true)
        .order('created_at', { ascending: false }).order('id', { ascending: false })
        .limit(1).maybeSingle();
      if (latest.error || latest.data?.id !== scope.userMessageLogId) return false;
    }
    // Completion precedes delivery. Still fence a pending claim or newer worker.
    return recovery
      ? !recovery.lease_token && recovery.respawnCount === (scope.generation ?? 0)
      : (scope.generation ?? 0) === 0;
  } catch {
    console.warn('[GearAgent] Outbound action eligibility unavailable; reply suppressed');
    return false;
  }
}