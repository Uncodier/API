import { supabaseAdmin } from '@/lib/database/supabase-client';
import { ASSISTANT_FAILURE_MESSAGE } from '@/lib/services/robot-instance/assistant-failure-policy';
import { redactRuntimeSecrets } from '@/app/api/cron/shared/runtime-log-context';
import { isIndependentGearAction } from '@/lib/services/robot-instance/gear-action-policy';

const DUPLICATE_WINDOW_MS = 60_000;

export async function insertUserActionLog(params: {
  instanceId: string;
  siteId: string;
  userId?: string | null;
  message: string;
  /** Server-derived HTTP submission primary key; never a raw client log ID. */
  actionId?: string;
  details?: Record<string, unknown>;
  skipDuplicateCheck?: boolean;
  agentId?: string | null;
  commandId?: string | null;
}): Promise<{ id: string }> {
  if (!params.actionId && !params.skipDuplicateCheck) {
    const since = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();

    const { data: existing, error: lookupError } = await supabaseAdmin
      .from('instance_logs')
      .select('id')
      .eq('instance_id', params.instanceId)
      .eq('site_id', params.siteId)
      .eq('log_type', 'user_action')
      .eq('trusted_user_action', true)
      .eq('message', params.message)
      .gte('created_at', since)
      .limit(1);

    if (lookupError) {
      throw new Error(`Failed to check existing user message: ${lookupError.message}`);
    }
    if (existing?.[0]?.id) {
      return { id: existing[0].id };
    }
  }

  const { data, error } = await supabaseAdmin
    .from('instance_logs')
    .insert({
      ...(params.actionId ? { id: params.actionId } : {}),
      log_type: 'user_action',
      level: 'info',
      message: params.message,
      details: {
        ...(params.details || {}),
        prompt_source: 'assistant_route',
      },
      // Older databases reject this column rather than ever accepting an unguarded node prompt.
      ...(typeof params.details?.instance_node_id === 'string' && { generic_node_checked: true }),
      trusted_user_action: true,
      instance_id: params.instanceId,
      site_id: params.siteId,
      user_id: params.userId || null,
      ...(params.agentId ? { agent_id: params.agentId } : {}),
      ...(params.commandId ? { command_id: params.commandId } : {}),
    })
    .select('id')
    .single();

  if(error?.code==='P0001' && ['screen_node_required','generic_node_unavailable'].includes(error.message)) throw new Error(error.message);
  if (error?.code === 'P0001' && error.message === 'plan_execution_busy') throw new Error('plan_execution_busy');
  if (params.actionId && error) {
    // Keep SQLSTATE, not diagnostic row contents. The HTTP caller must verify
    // the exact scoped incumbent before acknowledging a uniqueness conflict.
    if (error.code === '23505') throw Object.assign(new Error('User action already reserved'), { code: error.code });
    if (['requirement_execution_busy', 'instance_archived', 'original_instance_archived'].includes(error.message)) throw new Error(error.message);
    throw new Error('User action insertion could not be confirmed');
  }
  if (error || !data?.id || (params.actionId && data.id !== params.actionId)) {
    throw new Error(`Failed to persist user message: ${error?.message || 'no row returned'}`);
  }

  return { id: data.id };
}

export async function markRemoteInstanceError(params: {
  instanceId: string;
  siteId: string;
  userId?: string | null;
  errorMessage: string;
  userMessageLogId?: string | null;
  expectedGeneration?: number;
}): Promise<void> {
  let independent = false;
  if (params.userMessageLogId) {
    let query = supabaseAdmin.from('instance_logs').select('details')
      .eq('id', params.userMessageLogId).eq('instance_id', params.instanceId)
      .eq('site_id', params.siteId)
      .eq('log_type', 'user_action').eq('trusted_user_action', true);
    if (params.userId) query = query.eq('user_id', params.userId);
    const { data: action, error } = await query.single();
    if (error || !action) throw new Error('Failed to verify the failed user action');
    independent = Boolean(params.userId) && isIndependentGearAction(action.details);
  }
  // Fence late failures before writing either the instance status or its error log.
  if (params.expectedGeneration !== undefined && params.userMessageLogId &&
      !await setUserMessageStatus(params.userMessageLogId, 'failed', params.expectedGeneration)) return;
  const update = async () => supabaseAdmin
    .from('remote_instances')
    .update({
      status: 'error',
      updated_at: new Date().toISOString(),
    })
    .eq('id', params.instanceId).eq('site_id', params.siteId);

  const insert = async () => supabaseAdmin.from('instance_logs').insert({
    log_type: 'error',
    level: 'error',
    message: ASSISTANT_FAILURE_MESSAGE,
    details: {
      error: redactRuntimeSecrets(params.errorMessage).slice(0, 2000),
      source: 'assistant_retry_exhausted',
      ...(params.userMessageLogId ? { user_message_log_id: params.userMessageLogId } : {}),
    },
    instance_id: params.instanceId,
    site_id: params.siteId,
    user_id: params.userId || null,
  });
  // A denied status update must not suppress the error log, or vice versa.
  const [updated, logged, userLog] = await Promise.allSettled([
    independent ? Promise.resolve({ error: null }) : update(), insert(), params.userMessageLogId && params.expectedGeneration === undefined
      ? setUserMessageStatus(params.userMessageLogId, 'failed') : Promise.resolve(),
  ]);
  const updateError = updated.status === 'rejected' ? updated.reason : updated.value.error;
  const logError = logged.status === 'rejected' ? logged.reason : logged.value.error;
  if (logError) {
    throw new Error(`Failed to log robot error: ${logError.message}`);
  }
  if (updateError) {
    throw new Error(`Failed to mark robot as error: ${updateError.message}`);
  }
  if (userLog.status === 'rejected') throw userLog.reason;
}

export async function setUserMessageStatus(
  logId: string, status: 'completed' | 'failed' | 'paused', expectedGeneration?: number, waitingPlanId?: string,
  toolRetryFingerprint?: string, expectedTurnId?: string,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin.from('instance_logs').select('details')
    .eq('id', logId).eq('log_type', 'user_action').single();
  if (error || !data) throw new Error('Failed to read the user message status');
  // An explicit cancellation must not be undone by a late workflow checkpoint.
  if (data.details?.status === 'cancelled' || data.details?.status === 'stopped' ||
      (data.details?.status === 'paused' && data.details.recovery_pause_reason)) return false;
  if (expectedGeneration !== undefined) {
    if (data.details?.assistant_recovery?.respawnCount !== expectedGeneration || data.details?.assistant_recovery?.lease_token) return false;
    if (expectedTurnId !== data.details.assistant_recovery.turnId || data.details.assistant_recovery.requestHandoff) return false;
    // Durable retries may finish the remaining error-log/instance writes for this owner.
    if (data.details?.status === status) return true;
    if (data.details?.status !== 'running') return false;
  }
  if (data.details?.assistant_recovery) {
    const revision = data.details.assistant_recovery.revision;
    if (typeof revision !== 'string') throw new Error('Failed to save the user message status');
    // Settle the owned live turn on a definite result, never on a pause.
    // Only successful completion makes a creator's queue row eligible.
    let settled;
    if ((status === 'completed' && (expectedTurnId || data.details.assistant_recovery.turnId)) ||
        (status === 'failed' && expectedTurnId)) {
      const {inFlightKind,inFlightSince:_since,turnId,...snapshot}=data.details.assistant_recovery;
      if(!expectedTurnId || turnId !== expectedTurnId || expectedGeneration!==0 || waitingPlanId || snapshot.turnDispatched ||
          !snapshot.inFlight || inFlightKind!=='turn' || snapshot.execution?.executionMode!=='direct' ||
          snapshot.execution?.callerSource!=='interactive' || snapshot.stepRetry) return false;
      settled={...snapshot,inFlight:false,revision:crypto.randomUUID()};
    }
    // Do not overwrite a cancellation or a newer recovery checkpoint after the read.
    const patch = {
      details: { ...data.details, status,
        ...(settled && {assistant_recovery:settled}),
        ...(status==='failed' && expectedGeneration===0 && data.details.lead_bulk_user_session===true &&
          toolRetryFingerprint && /^[a-f0-9]{64}$/.test(toolRetryFingerprint) && {tool_retry_fingerprint:toolRetryFingerprint}),
        ...(waitingPlanId && status === 'completed' && data.details.assistant_recovery.inFlightKind === 'plan' && data.details.assistant_recovery.execution?.executionMode === 'harness' && {
        assistant_recovery: { ...data.details.assistant_recovery, revision: crypto.randomUUID(), waitingPlanId },
      }) },
    };
    const commit = () => supabaseAdmin.from('instance_logs').update(patch).eq('id', logId).eq('log_type', 'user_action')
      .eq('details->>status', data.details.status)
      .eq('details->assistant_recovery->>revision', revision).select('id').maybeSingle();
    if (settled) {
      // A live HTTP turn has no SDK retry of this step. Retry only the same
      // fenced status write, never the inference, tool operation or result log.
      // The new revision is unique to this exact settlement attempt.
      for (let attempt = 0; attempt < 2; attempt++) {
        const write = await Promise.resolve(commit()).catch(() => null);
        if (write && !write.error && write.data?.id === logId) return true;
        const observed = await supabaseAdmin.from('instance_logs').select('details')
          .eq('id',logId).eq('log_type','user_action').eq('trusted_user_action',true).maybeSingle();
        if (observed.error || !observed.data) throw Error('Failed to verify live turn status');
        const current = observed.data.details;
        if (current?.status === status && current.assistant_recovery?.revision === settled.revision) return true;
        if (current?.status !== 'running' || current.assistant_recovery?.revision !== revision ||
            current.assistant_recovery.turnId !== expectedTurnId) return false;
      }
      throw Error('Failed to confirm live turn status');
    }
    const { data: saved, error: saveError } = await commit();
    if (saveError || (!saved && expectedGeneration === undefined)) throw new Error('Failed to save the user message status');
    return Boolean(saved);
  }
  const { error: updateError } = await supabaseAdmin.from('instance_logs').update({
    details: { ...(data.details || {}), status },
  }).eq('id', logId).eq('log_type', 'user_action');
  if (updateError) throw new Error('Failed to save the user message status');
  return true;
}

export async function withRetries<T>(
  fn: () => Promise<T>,
  attempts = 3,
  delayMs = 300
): Promise<T> {
  let lastError: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (i < attempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * 2 ** (i - 1)));
      }
    }
  }
  throw lastError;
}
