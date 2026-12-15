import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { canonicalRecoveryJson, cloneRecoveryJson, isRecord } from '@/lib/services/robot-instance/assistant-recovery-schema';

type ObservedTurn = { id: string; site_id: string; user_id: string; revision: string };
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const scopeParams = (instance: string, a: ObservedTurn) => ({
  p_action: a.id, p_instance: instance, p_site: a.site_id, p_user: a.user_id, p_revision: a.revision,
});

// Cron projections are hints only. This RPC locks and independently checks the
// observed revision, scope, phase and inactivity before writing a pause + notice.
export async function pauseStalledTurn(instance: string, action: ObservedTurn) {
  const { data, error } = await supabaseAdmin.rpc('pause_stalled_assistant_turn', scopeParams(instance, action));
  return !error && ['paused_session_required', 'paused_recovery_limit', 'paused_execution_interrupted', 'skipped_changed_checkpoint'].includes(data)
    ? data as string : 'recovery_check_failed';
}

/** Same canonicalization as captureRecoveryNodeFingerprint. SQL supplies the
 * bounded input projection and its DB digest from a single read snapshot. */
export function matchesStalledNodeGraph(graph: unknown, nodeId: string, fingerprint: string) {
  if (!isRecord(graph) || !isRecord(graph.target) || graph.target.id !== nodeId || !Array.isArray(graph.linked)) return false;
  try {
    const snapshot = cloneRecoveryJson({ target: graph.target, linked: graph.linked }, 2 * 1024 * 1024);
    snapshot.linked.sort((a, b) => canonicalRecoveryJson(a).localeCompare(canonicalRecoveryJson(b)));
    return createHash('sha256').update(canonicalRecoveryJson(snapshot)).digest('hex') === fingerprint;
  } catch { return false; }
}

export async function pauseStalledNodeTurn(instance: string, action: ObservedTurn & {
  node_id: string; fingerprint: unknown; tries: unknown;
}) {
  if (!digest(action.fingerprint) || typeof action.tries !== 'number' || !Number.isSafeInteger(action.tries) || action.tries < 0) {
    return 'skipped_unsafe_checkpoint';
  }
  const node = { ...scopeParams(instance, action), p_node: action.node_id, p_generation: action.tries };
  const { data, error } = await supabaseAdmin.rpc('inspect_stalled_assistant_node', node);
  if (error) return 'recovery_check_failed';
  if (!isRecord(data) || !digest(data.version) || !matchesStalledNodeGraph(data.graph, action.node_id, action.fingerprint)) return 'skipped_changed_checkpoint';
  const write = await supabaseAdmin.rpc('pause_stalled_assistant_turn', {
    ...node, p_fingerprint: action.fingerprint, p_graph_version: data.version,
  });
  return !write.error && ['paused_execution_interrupted','skipped_changed_checkpoint'].includes(write.data)
    ? write.data as string : 'recovery_check_failed';
}