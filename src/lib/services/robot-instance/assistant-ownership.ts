import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { RecoveryError, type AssistantRecoveryScope, type AssistantRecoveryExecution } from './assistant-recovery-schema';
import { safeRecovery, readRecovery, assertOwner, persistCheckpoint, guardRecordAskResume } from './assistant-recovery-store';

/** Previously admitted checkpoints keep their original protected ownership marker. */
export function hasAssistantOwner(details:Record<string,unknown>) {
  const value=details.assistant_owner_hash ?? details.native_canvas_owner_hash;
  return typeof value==='string' && /^[a-f0-9]{64}$/.test(value) &&
    (details.assistant_owner_hash===undefined || details.native_canvas_owner_hash===undefined ||
      details.assistant_owner_hash===details.native_canvas_owner_hash);
}

/** The standby is part of the original admission. No respawn, new user action,
 * adoption by age, plan controls or fresh private authorization. */
export async function consumeRequestHandoff(scope: AssistantRecoveryScope,
  authorize: (routing: NonNullable<AssistantRecoveryExecution['executionRouting']>) => Promise<void>) {
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    const { requestHandoff, execution, ...saved } = active.snapshot;
    if (!requestHandoff || saved.uncertainToolEffect || saved.restrictedTurnEvidence || !saved.messages.length ||
        !active.message || active.details.prompt_source !== 'assistant_route' || !active.details.ask_request_sha256 ||
        !hasAssistantOwner(active.details) || active.details.ask_linked_record_ids ||
        execution.executionRouting?.siteId !== scope.siteId) throw new RecoveryError('inactive');
    guardRecordAskResume(active);
    try {
      await authorize(execution.executionRouting);
      const instance = await supabaseAdmin.from('remote_instances').select('id,user_id,is_archived')
        .eq('id',scope.instanceId).eq('site_id',scope.siteId).eq('user_id',scope.userId).eq('is_archived',false).maybeSingle();
      // Without a live RLS grant only the current owner can continue.
      if (instance.error || instance.data?.id !== scope.instanceId || instance.data.user_id !== scope.userId ||
          instance.data.is_archived !== false) throw new RecoveryError('private_context_unavailable');
    } catch {
      // No ghost ownership: a denied handoff must not sit running forever,
      // nor can it be converted into a cron takeover after membership changes.
      await persistCheckpoint(scope, active, { ...active.details, status:'paused', recovery_pause_reason:'session_required' });
      throw new RecoveryError('private_context_unavailable');
    }
    // Keep the immutable admission for the SQL enrollment guard. The worker
    // receives only the narrowed view, never the live capabilities.
    const snapshot = { ...saved, revision: randomUUID(), execution };
    await persistCheckpoint(scope, active, { ...active.details, assistant_recovery: snapshot });
    const { catalogUserSession: _catalog, leadBulkUserSession: _lead, ...ordinary } = execution;
    return { snapshot: { ...snapshot, execution:ordinary }, message: active.message };
  });
}
