import { randomUUID } from 'node:crypto';
import { askRecordSourceIds, requireFreshRecordAsk } from './ask-record-grounding';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { captureRecoveryNodeFingerprint } from './assistant-recovery-fingerprint';
import { protectConnectorCheckpoint } from './connector-recovery-checkpoint';
import { isIndependentGearAction } from './gear-action-policy';
import { segmentHistory, verifyHistorySegment, type HistorySegment } from './assistant-history-segment';
import { assertRecoveryScope, canonicalRecoveryJson, cloneRecoveryJson, isRecord, parseRecoveryCheckpoint, parseRecoverySnapshot, RecoveryError, type AssistantRecoveryExecution, type AssistantRecoveryScope, type AssistantRecoverySnapshot } from './assistant-recovery-schema';

const ACTION_COLUMNS = 'id,instance_id,site_id,user_id,log_type,trusted_user_action,details,created_at,message';
const MAX_ACTION_DETAILS_BYTES = 4 * 1024 * 1024;
type Action = { details: Record<string, unknown>; createdAt?: string; message?: string };
export type ActiveRecovery = Action & { snapshot: AssistantRecoverySnapshot };

/** Internal server boundary only. The caller must already authorize this trusted scope. */
function scopedAction(scope: AssistantRecoveryScope) {
  return supabaseAdmin.from('instance_logs').select(ACTION_COLUMNS)
    .eq('id', scope.userMessageLogId).eq('instance_id', scope.instanceId)
    .eq('site_id', scope.siteId).eq('user_id', scope.userId)
    .eq('log_type', 'user_action').eq('trusted_user_action', true);
}

async function assertLatest(scope: AssistantRecoveryScope, details: Record<string, unknown>): Promise<void> {
  // Gear turns share history, not ownership. The exact trusted action, status and
  // generation checks still fence cancellation, duplicate workers and stale claims.
  if (isIndependentGearAction(details)) return;
  // Deliberately not user-filtered: a new action from another tenant member supersedes this one.
  const { data, error } = await supabaseAdmin.from('instance_logs').select('id')
    .eq('instance_id', scope.instanceId).eq('site_id', scope.siteId)
    .eq('log_type', 'user_action').eq('trusted_user_action', true)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1);
  if (error) throw new RecoveryError('storage_unavailable');
  if (!data?.length || data[0].id !== scope.userMessageLogId) throw new RecoveryError('inactive');
}

export async function readAction(scope: AssistantRecoveryScope, options: { admission?: AssistantRecoveryExecution; allowPaused?: boolean } = {}): Promise<Action> {
  assertRecoveryScope(scope);
  const { data, error } = await scopedAction(scope).maybeSingle();
  if (error) throw new RecoveryError('storage_unavailable');
  if (!data || data.id !== scope.userMessageLogId || data.instance_id !== scope.instanceId ||
      data.site_id !== scope.siteId || data.user_id !== scope.userId ||
      data.log_type !== 'user_action' || data.trusted_user_action !== true) throw new RecoveryError('missing');
  if (data.details !== null && !isRecord(data.details)) throw new RecoveryError('invalid_state');
  const originalDetails = cloneRecoveryJson(data.details, MAX_ACTION_DETAILS_BYTES, false);
  const details: Record<string, unknown> = originalDetails ?? {};
  if (details.status !== 'running' && !(options.allowPaused && details.status === 'paused') &&
      !(options.admission && !Object.hasOwn(details, 'status'))) {
    throw new RecoveryError('inactive');
  }
  // Before a checkpoint exists, only the server workflow's Gear/direct admission
  // may bind independence. A mutable metadata flag cannot authorize another host.
  const admissionDetails = options.admission && !Object.hasOwn(details, 'assistant_recovery')
    ? { ...details, assistant_recovery: { execution: options.admission } } : details;
  await assertLatest(scope, admissionDetails);
  return { details, createdAt: data.created_at, message: data.message };
}

export async function readRecovery(scope: AssistantRecoveryScope, options?: { allowPaused: boolean }): Promise<ActiveRecovery> {
  const read = () => readAction(scope, options);
  const action = await read();
  if (!Object.hasOwn(action.details, 'assistant_recovery')) throw new RecoveryError('missing');
  const snapshot = parseRecoverySnapshot(action.details.assistant_recovery);
  if (snapshot.execution.instanceNodeId) {
    const fingerprint = await captureRecoveryNodeFingerprint(scope, snapshot.execution.instanceNodeId);
    if (fingerprint !== snapshot.nodeFingerprint) throw new RecoveryError('context_changed');
    // A cancellation/new action during the multi-query fingerprint read must not be overlooked.
    const current = await read();
    if (canonicalRecoveryJson(current.details) !== canonicalRecoveryJson(action.details)) {
      throw new RecoveryError('conflict');
    }
  }
  return { ...action, snapshot };
}

export function assertOwner(scope: AssistantRecoveryScope, snapshot: AssistantRecoverySnapshot): void {
  if (snapshot.lease_token || snapshot.respawnCount !== (scope.generation ?? 0)) {
    throw new RecoveryError('conflict');
  }
  // A legacy writer without a permit cannot settle or observe a new-style turn.
  if (scope.turnId !== snapshot.turnId) throw new RecoveryError('superseded');
}

function scopedUpdate(scope: AssistantRecoveryScope, details: Record<string, unknown>) {
  const query = supabaseAdmin.from('instance_logs').update({ details })
    .eq('id', scope.userMessageLogId).eq('instance_id', scope.instanceId)
    .eq('site_id', scope.siteId).eq('user_id', scope.userId)
    .eq('log_type', 'user_action').eq('trusted_user_action', true);
  return scope.turnId ? query.eq('details->assistant_recovery->>turnId', scope.turnId) : query;
}

export async function compareAndSwap(scope: AssistantRecoveryScope, action: Action, snapshot: AssistantRecoverySnapshot): Promise<AssistantRecoverySnapshot> {
  const next = { ...snapshot, revision: randomUUID() };
  const details = { ...action.details, status: 'running', assistant_recovery: next };
  await assertLatest(scope, details);
  let query = scopedUpdate(scope, details);
  // Bounded JSON-path filters work even with multi-MiB receipts. Recovery writers
  // own the revision; all status writers must CAS the observed status/revision.
  // Unrelated details are preserved from this read, not merged transactionally.
  if (Object.hasOwn(action.details, 'assistant_recovery')) {
    const previous = parseRecoverySnapshot(action.details.assistant_recovery);
    query = query.eq('details->assistant_recovery->>revision', previous.revision)
      .eq('details->>status', 'running');
  } else {
    query = query.is('details->assistant_recovery', null);
    query = action.details.status === 'running'
      ? query.eq('details->>status', 'running') : query.is('details->>status', null);
  }
  const { data, error } = await query.select('id');
  if (error || !data || data.length !== 1 || data[0].id !== scope.userMessageLogId) {
    throw new RecoveryError('conflict');
  }
  // No cross-row transaction is available without DDL. Recheck after the CAS;
  // callers also guard immediately before the model and each external tool effect.
  const current = await readRecovery(scope);
  if (canonicalRecoveryJson(current.details) !== canonicalRecoveryJson(details)) throw new RecoveryError('conflict');
  return next;
}

export async function safeRecovery<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    throw new RecoveryError('storage_unavailable');
  }
}

export function projectCheckpoint(input: unknown, execution: AssistantRecoveryExecution): CheckpointInput & { restrictedTurnEvidence?: true } {
  // Keep JSON shape and byte budgets on both sides of the privacy projection.
  const frozen = parseRecoveryCheckpoint(input, false);
  return protectConnectorCheckpoint(frozen, execution.catalogUserSession === true)
    ? { ...frozen, restrictedTurnEvidence: true as const } : frozen;
}

export function ownedDetails(active: ActiveRecovery, snapshot: AssistantRecoverySnapshot): Record<string, unknown> {
  const next = parseRecoverySnapshot({ ...snapshot, revision: randomUUID() });
  return cloneRecoveryJson({ ...active.details, assistant_recovery: next }, MAX_ACTION_DETAILS_BYTES, false);
}

/** A single logical write: both the body (including its new revision) and the
 * filter on the original revision stay identical even if the response is lost. */
export async function persistCheckpoint(scope: AssistantRecoveryScope, active: ActiveRecovery, details: Record<string, unknown>,
  segment?: HistorySegment) {
  const expected = canonicalRecoveryJson(details);
  await assertLatest(scope, active.details);
  for (let attempt = 0; attempt < 2; attempt++) {
    let ambiguous = false;
    try {
      const { error, status } = segment ? await supabaseAdmin.rpc('commit_assistant_history_segment', {
        p_action: scope.userMessageLogId, p_site: scope.siteId, p_instance: scope.instanceId, p_user: scope.userId,
        p_revision: active.snapshot.revision, p_generation: active.snapshot.respawnCount, p_turn: scope.turnId ?? null,
        p_details: details, p_rows: segment.rows,
      }) : await scopedUpdate(scope, details)
        .eq('details->>status', 'running')
        .eq('details->assistant_recovery->>revision', active.snapshot.revision)
        .eq('details->assistant_recovery->>respawnCount', String(active.snapshot.respawnCount))
        .is('details->assistant_recovery->>lease_token', null).select('id');
      // No point resending a definite client/permission rejection. Transport
      // failures may arrive as status 0 rather than a rejected promise.
      ambiguous = Boolean(error && (!status || status >= 500 || [408, 429].includes(status)));
    } catch { ambiguous = true; }

    // Reconcile even on success or a zero-row result. This also checks latest
    // trusted action, node fingerprint, owner and cancellation before retrying.
    const current = await readRecovery(scope, { allowPaused: details.status === 'paused' });
    // Begin creates a permit; settlement consumes it. Verify the intended
    // post-image, never adopt whatever permit happens to be on a fresh read.
    const observed = canonicalRecoveryJson(current.details);
    if (observed === expected) {
      assertOwner({ ...scope, turnId: (details.assistant_recovery as AssistantRecoverySnapshot).turnId }, current.snapshot);
      return;
    }
    if (observed !== canonicalRecoveryJson(active.details)) throw new RecoveryError('superseded');
    assertOwner(scope, current.snapshot);
    if (!ambiguous) break;
  }
  throw new RecoveryError('storage_unavailable');
}

export type CheckpointInput = { messages: unknown[]; continuation?: { responseNodeIds: string[] } };

/** Read back one page only in its active action. A missing/corrupt archive
 * cannot be interpreted as evidence that an earlier operation never happened. */
export async function readAssistantHistorySegment(scope: AssistantRecoveryScope, head: HistorySegment['head']) {
  return safeRecovery(async () => {
    const { snapshot } = await readRecovery(scope);
    assertOwner(scope, snapshot);
    if (!snapshot.history || head.through > snapshot.history.through) throw new RecoveryError('invalid_state');
    const { data, error } = await supabaseAdmin.rpc('read_assistant_history_segment', {
      p_action: scope.userMessageLogId, p_site: scope.siteId, p_instance: scope.instanceId, p_user: scope.userId,
      p_revision: snapshot.revision, p_digest: head.digest,
    });
    if (error || !data) throw new RecoveryError('storage_unavailable');
    const segment: HistorySegment = { head, previous: data.previous, rows: data.rows };
    verifyHistorySegment(scope, segment);
    return segment;
  });
}

/** Both edges of a model turn use exactly the same validate/write/settle rule. */
export async function saveOwnedCheckpoint(scope: AssistantRecoveryScope, active: ActiveRecovery, build: () => AssistantRecoverySnapshot,
  confirmed?: (revision: string, window?: unknown[]) => void): Promise<'saved' | 'paused'> {
  let details: Record<string, unknown>;
  let segment: HistorySegment | undefined;
  try {
    const next = build();
    if (!next.inFlight && active.snapshot.inFlightKind === 'turn') {
      const split = segmentHistory(scope, next.messages, active.snapshot.history);
      if (split) {
        segment = split.segment;
        next.history = segment.head;
        next.messages = split.messages;
        if (split.uncertain) next.restrictedTurnEvidence = next.uncertainToolEffect = true;
      }
    }
    details = ownedDetails(active, next);
  } catch (error) {
    if (!(error instanceof RecoveryError) || error.code !== 'invalid_state') throw error;
    // Do not persist the rejected input or lose the prior tool evidence.
    await persistCheckpoint(scope, active, { ...active.details, status: 'paused', recovery_pause_reason: 'checkpoint_rejected' });
    return 'paused';
  }
  await persistCheckpoint(scope, active, details, segment);
  // Use the exact CAS body reconciled by persistCheckpoint, never a later read
  // which might already belong to the next worker.
  const saved = details.assistant_recovery as AssistantRecoverySnapshot;
  if (segment) confirmed?.(saved.revision, saved.messages);
  else confirmed?.(saved.revision);
  return 'saved';
}

// A respawn no longer has the original interactive admission. Inspect the
// trusted action itself, not the synthetic continuation prompt or transcript.
export function guardRecordAskResume(active: ActiveRecovery) {
  if (active.details.workspace_provider === 'desktop') throw new RecoveryError('in_flight');
  if (!active.snapshot.execution.instanceNodeId && active.snapshot.execution.callerSource === 'interactive' && active.message) {
    requireFreshRecordAsk(askRecordSourceIds(active.message));
  }
}
