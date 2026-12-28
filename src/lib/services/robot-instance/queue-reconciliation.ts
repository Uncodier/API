import { getRun } from 'workflow/api';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { queueCheckpoint } from './queue-checkpoint';

const uuid = z.string().uuid();
const binding = z.object({ action_id: uuid, run_id: z.string().min(1).max(256),
  kind: z.enum(['direct','standby','queue']), site_id: uuid, instance_id: uuid, user_id: uuid });
type Binding = z.infer<typeof binding>;

// Call only after a successful start of the action just admitted on the server.
// Failing to journal its ID cannot turn an accepted dispatch into a retry.
export async function bindQueueRun(action: string, run: string | undefined, kind: Binding['kind']) {
  if (!run) return;
  try {
    const { error } = await supabaseAdmin.rpc('bind_queue_run', {
      p_action: action, p_run: run, p_kind: kind,
    }).abortSignal(AbortSignal.timeout(2500));
    if (!error) return;
  } catch { /* Keep the original execution and acknowledgement. */ }
  console.warn('[Assistant queue] Run reference unavailable');
}

async function terminal(row: Binding) {
  const run = getRun(row.run_id);
  const state = await run.status;
  // Standby is not proof that the live HTTP owner stopped. Only its actual
  // successful conversation result proves that a handoff ran to completion.
  if (state === 'failed' || state === 'cancelled') return row.kind === 'standby' ? null : 'paused';
  if (state !== 'completed') return null;
  const result = await run.returnValue;
  if (!result || typeof result !== 'object') return null;
  const outcome = result as Record<string, unknown>;
  if (outcome.instance_id !== row.instance_id || outcome.plan_id || outcome.requirement_id || outcome.instance_node_id ||
      outcome.success === false || outcome.code || outcome.resource_private) return null;
  if (outcome.execution_status === 'conversation_completed' ||
    (outcome.execution_status === undefined && outcome.message === 'Execution completed successfully' &&
      typeof outcome.assistant_response === 'string' && outcome.assistant_response.trim())) return 'completed';
  return null;
}

async function recover(row: Binding) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const status = await Promise.race([terminal(row), new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), 3000);
  })]).finally(() => clearTimeout(timer));
  if (!status) return false;
  const { data, error } = await supabaseAdmin.from('instance_logs').select('details')
    .eq('id', row.action_id).eq('site_id', row.site_id).eq('instance_id', row.instance_id).eq('user_id', row.user_id)
    .eq('log_type', 'user_action').eq('trusted_user_action', true).eq('details->>status', 'running')
    .abortSignal(AbortSignal.timeout(3000)).maybeSingle();
  if (error || !data?.details) return false;
  const revision = queueCheckpoint(data.details);
  if (!revision) return false;
  const result = await supabaseAdmin.rpc('settle_queue_action', {
    p_site: row.site_id, p_instance: row.instance_id, p_actor: row.user_id, p_action: row.action_id,
    p_revision: revision, p_status: status, p_run: row.run_id,
  }).abortSignal(AbortSignal.timeout(3000));
  return !result.error && result.data === true;
}

/** Authenticated cron only. No dispatch or retry is performed here. */
export async function reconcileQueue() {
  const claims = await supabaseAdmin.rpc('reconcile_queue_claims').abortSignal(AbortSignal.timeout(5000));
  const due = await supabaseAdmin.rpc('due_queue_runs').abortSignal(AbortSignal.timeout(5000));
  if (claims.error || due.error || !Array.isArray(due.data)) throw Error('Queue reconciliation unavailable');
  let settled = 0, unavailable = 0;
  for (const item of due.data.slice(0, 8)) {
    try { if (await recover(binding.parse(item))) settled++; }
    catch { unavailable++; }
  }
  return { claims: claims.data, settled, unavailable };
}