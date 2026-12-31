import { assistantFeature } from '@/lib/harness/assistant-features';
import { defaultAskLevel, isAskLevel } from '../ai/ask-brain';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { start } from 'workflow/api';
import { bindQueueRun } from './queue-reconciliation';
import { canToolPrincipalAccessSite } from '@/lib/security/tool-request-principal';
import { runAssistantWorkflow } from '@/app/api/robots/instance/assistant/workflow';
import { insertUserActionLog } from '@/app/api/robots/instance/assistant/user-message-log';
import { resolveAssistantRequestMode } from '@/app/api/robots/instance/assistant/execution-mode';

export type PendingWorkStatus = 'pending' | 'claimed' | 'sent' | 'cancelled';

export interface PendingWorkRow {
  id: string;
  instance_id: string;
  site_id: string;
  user_id?: string | null;
  message: string;
  activity?: string | null;
  context?: unknown;
  system_prompt?: string | null;
  status: PendingWorkStatus;
  claimed_at?: string | null;
  actor_verified?: boolean;
}

export function isRunningUserAction(log: { log_type?: string; details?: { status?: string } | null; status?: string }): boolean {
  return log.log_type === 'user_action' && (log.status ?? log.details?.status) === 'running';
}

export function isInstanceIdleFromLogs(logs: Array<{ log_type?: string; details?: { status?: string } | null; status?: string }>): boolean {
  return !logs.some(isRunningUserAction);
}

export function groupOldestPendingByInstance(rows: PendingWorkRow[]): PendingWorkRow[] {
  const byInstance = new Map<string, PendingWorkRow>();
  for (const row of rows) {
    const current = byInstance.get(row.instance_id);
    if (!current) {
      byInstance.set(row.instance_id, row);
      continue;
    }
    if (current.status !== 'claimed' && row.status === 'claimed') {
      byInstance.set(row.instance_id, row);
    }
  }
  return Array.from(byInstance.values());
}

export async function loadPendingRows(): Promise<PendingWorkRow[]> {
  const { data, error } = await supabaseAdmin
    .from('instance_pending_work')
    .select('id, instance_id, site_id, user_id, status')
    .eq('actor_verified', true).in('status', ['pending','claimed'])
    .order('created_at', { ascending: true }).order('id', { ascending: true })
    .limit(200);

  if (error) {
    throw new Error(`Failed to load pending work: ${error.message}`);
  }
  return (data || []) as PendingWorkRow[];
}

export async function loadReadyPendingRows(): Promise<PendingWorkRow[]> {
  if (typeof supabaseAdmin.rpc === 'function') {
    const { data, error } = await supabaseAdmin.rpc(
      'load_ready_pending_work',
      { p_limit: 200 },
    );
    if (!error && Array.isArray(data)) return data as PendingWorkRow[];
    // Never take another row after a possibly committed claim. Only a
    // definitively absent RPC permits the old query-only deployment path.
    if (error?.code !== 'PGRST202') throw Error('Ready-work claim unconfirmed');
  }
  const pending = groupOldestPendingByInstance(await loadPendingRows()).filter(row => row.status === 'pending');
  const readiness = await Promise.all(
    pending.map(async (row) => ({
      row,
      idle: await isInstanceIdle(row.instance_id),
    })),
  );
  return readiness.filter(({ idle }) => idle).map(({ row }) => row);
}

export async function isInstanceIdle(instanceId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('instance_logs')
    .select('log_type,status:details->>status')
    .eq('instance_id', instanceId)
    .eq('log_type', 'user_action')
    .eq('details->>status', 'running')
    .limit(1);

  if (error || !Array.isArray(data)) throw new Error('Failed to check instance idle state');
  return isInstanceIdleFromLogs(data);
}

const PENDING_FIELDS = 'id, instance_id, site_id, user_id, message, activity, context, system_prompt, status, actor_verified, claimed_at';
type QueueScope = Pick<PendingWorkRow, 'id' | 'site_id' | 'instance_id' | 'user_id'>;
type QueueDb = Pick<typeof supabaseAdmin, 'from'>;

/** Only the winner of this exact CAS owns dispatch. Browser callers use their own RLS client. */
export async function claimPendingWork(row: QueueScope, db: QueueDb = supabaseAdmin): Promise<PendingWorkRow | null> {
  if (!row.user_id) return null;
  const { data, error } = await db.from('instance_pending_work').update({ status: 'claimed', claimed_at: new Date().toISOString() })
    .eq('id', row.id).eq('instance_id', row.instance_id).eq('site_id', row.site_id).eq('user_id', row.user_id)
    .eq('actor_verified', true).eq('status', 'pending').select(PENDING_FIELDS).maybeSingle();
  if (error) throw new Error('Pending command claim could not be confirmed');
  if (!data) return null;
  if (data.id !== row.id || data.instance_id !== row.instance_id || data.site_id !== row.site_id || data.user_id !== row.user_id ||
      data.actor_verified !== true || data.status !== 'claimed' || typeof data.claimed_at !== 'string') throw new Error('Pending command claim could not be confirmed');
  return data as PendingWorkRow;
}

/** A concurrent owner/cancel cannot be overwritten by a late acknowledgement or release. */
export async function finishPendingClaim(row: PendingWorkRow, status: 'pending' | 'sent', db: QueueDb = supabaseAdmin) {
  if (!row.user_id || !row.claimed_at || row.status !== 'claimed') throw new Error('Missing pending work claim');
  const patch = status === 'sent' ? { status, sent_at: new Date().toISOString() } : { status, claimed_at: null };
  const { data, error } = await db.from('instance_pending_work').update(patch)
    .eq('id', row.id).eq('instance_id', row.instance_id).eq('site_id', row.site_id).eq('user_id', row.user_id)
    .eq('actor_verified', true).eq('status', 'claimed').eq('claimed_at', row.claimed_at).select('id,status').maybeSingle();
  if (error || data?.id !== row.id || data.status !== status) throw new Error('Pending command state could not be confirmed');
}

export function stringifyPendingContext(context: unknown): string | undefined {
  if (context == null) return undefined;
  if (typeof context === 'string') return context;
  try {
    return JSON.stringify(context);
  } catch {
    return undefined;
  }
}

export function expectedResultsFromContext(context: unknown): number {
  if (!context || typeof context !== 'object') return 1;
  const record = context as Record<string, unknown>;
  const amount = record.expected_results_amount ?? (record.parameters as Record<string, unknown> | undefined)?.expectedResults;
  const parsed = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(Math.floor(parsed), 20);
}

export async function startPendingAssistant(row: PendingWorkRow): Promise<void> {
  // The dispatch argument and historical rows are not proof of actor admission.
  if (!row.user_id || !row.claimed_at || row.status !== 'claimed') throw new Error('Pending work actor admission is unavailable');
  const admission = await supabaseAdmin.from('instance_pending_work').select('id,user_id,actor_verified,reasoning_effort')
    .eq('id', row.id).eq('site_id', row.site_id).eq('instance_id', row.instance_id).eq('user_id', row.user_id)
    .eq('actor_verified', true).eq('status', 'claimed').eq('claimed_at', row.claimed_at).maybeSingle();
  if (admission.error || admission.data?.id !== row.id || admission.data.actor_verified !== true || admission.data.user_id !== row.user_id) {
    throw new Error('Pending work actor admission is unavailable');
  }
  const { data: instance, error } = await supabaseAdmin
    .from('remote_instances')
    .select('site_id, user_id, status, is_archived')
    .eq('id', row.instance_id)
    .single();

  if (error || !instance || instance.is_archived === true) {
    throw new Error('Instance not found');
  }

  const siteId = row.site_id;
  if (siteId !== instance.site_id) throw new Error('Pending work instance scope mismatch');
  const userId = row.user_id;
  if (!userId || !await canToolPrincipalAccessSite({ internal: false, userId, siteId }, siteId)) {
    throw new Error('Pending work requires a verified, currently authorized actor');
  }
  const activity = row.activity || 'ask';
  const ask = activity === 'ask' && expectedResultsFromContext(row.context) === 1;
  // Enqueue is the snapshot boundary. Pre-migration NULLs mean the historical
  // default, never the owner's preference at claim or retry time.
  const reasoningEffort = !ask ? undefined : userId === instance.user_id
    ? admission.data.reasoning_effort ?? 'astra-low' : defaultAskLevel;
  if (reasoningEffort != null && !isAskLevel(reasoningEffort)) throw Error('Invalid queued effort');
  const askOptions = {
    ...(reasoningEffort && { reasoningEffort }),
    ...(ask && process.env.ASSISTANT_OBJECTIVE_SITES?.split(',').some(id => id.trim() === siteId) && { askReview:'v2' as const }),
  };
  const contextString = stringifyPendingContext(row.context);
  const executionMode = row.activity === 'plan' ? resolveAssistantRequestMode(undefined, row.system_prompt ?? undefined) : 'direct';
  const { admitAssistantRouting } = await import('@/app/api/robots/instance/assistant/execution-routing');
  const executionRouting = await admitAssistantRouting(siteId);

  // The pending row is the stable action key. An ambiguous insert/start is never replayed,
  // even if a competing cron or a later submission managed to claim this row again.
  const userAction = await insertUserActionLog({
    actionId: row.id,
    instanceId: row.instance_id,
    siteId,
    userId,
    message: row.message,
    skipDuplicateCheck: true,
    details: {
      instance_status: instance.status || 'running',
      status: 'running',
      request_type: activity,
      context: row.context || undefined,
      prompt_source: 'pending_work',
      queue_claimed_at: row.claimed_at,
      ...askOptions,
      execution_mode: executionMode,
    },
  }).catch((error: unknown) => {
    if (error instanceof Error && ['plan_execution_busy', 'requirement_execution_busy'].includes(error.message)) {
      throw new PendingAdmissionBusy('Instance is busy');
    }
    throw error;
  });
  if (userAction.id !== row.id) throw new Error('Pending action reservation is unconfirmed');

  const run = await start(runAssistantWorkflow, [
    row.instance_id,
    row.message,
    siteId,
    userId,
    [],
    false,
    row.system_prompt || undefined,
    undefined,
    undefined,
    undefined,
    expectedResultsFromContext(row.context),
    contextString,
    undefined,
    { ...askOptions, ...(ask && { modelProfile: 'instance-assistant' as const }),
      userMessageLogId: userAction.id, executionMode, executionRouting, callerSource: 'background' },
  ]);
  if (executionMode === 'direct') await bindQueueRun(userAction.id, run?.runId, 'queue');
}

export async function processPendingWorkTick() {
  return processRows(await loadReadyPendingRows());
}

/** The signal is only a hint. Never accept a pending row, message, user or
 * claim from it. The database orders and fences both event and sweep workers. */
export async function processPendingWorkSignal(siteId: string, instanceId: string) {
  if (!assistantFeature('pending', process.env)) return [];
  if (!siteId || !instanceId) throw Error('Missing queue scope');
  const {data,error} = await supabaseAdmin.rpc('claim_ready_pending_work', {
    p_site: siteId, p_instance: instanceId, p_limit: 1,
  });
  if (error || !Array.isArray(data) || data.length > 1 || data.some(row =>
      row?.site_id !== siteId || row?.instance_id !== instanceId || row.status !== 'claimed' ||
      row.actor_verified !== true || !row.claimed_at)) throw Error('Queue admission unconfirmed');
  return processRows(data);
}

async function processRows(oldestByInstance: PendingWorkRow[]) {
  const results: Array<{ instance_id: string; status: string }> = [];

  for (const row of oldestByInstance) {
    try {
      const claimed = row.status === 'claimed' ? row : await claimPendingWork(row);
      if (!claimed) {
        results.push({ instance_id: row.instance_id, status: 'claim_failed' });
        continue;
      }

      try {
        await startPendingAssistant(claimed);
        await finishPendingClaim(claimed, 'sent');
        results.push({ instance_id: row.instance_id, status: 'sent' });
      } catch (error) {
        // Only a definitive rejection before the action insert may release the claim.
        const busy = isPendingAdmissionBusy(error);
        if (busy) await finishPendingClaim(claimed, 'pending');
        results.push({ instance_id: row.instance_id, status: busy ? 'busy' : 'unconfirmed' });
      }
    } catch {
      results.push({ instance_id: row.instance_id, status: 'unconfirmed' });
    }
  }

  return results;
}

export function isPendingAdmissionBusy(error: unknown) {
  return error instanceof PendingAdmissionBusy;
}

class PendingAdmissionBusy extends Error {}
