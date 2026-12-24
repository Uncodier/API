import { randomUUID } from 'node:crypto';
import { askRecordSourceIds, requireFreshRecordAsk } from './ask-record-grounding';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { captureRecoveryNodeFingerprint } from './assistant-recovery-fingerprint';
import { buildInterruptedRecoveryContext, mergeInterruptedRecoveryContext, summarizeRecoveryTool, type RecoveryToolObservation } from './assistant-recovery-context';
import { hasUnknownToolEffect, interruptedContextHasUnknownToolEffect, observationHasUnknownToolEffect } from './assistant-recovery-tool-effect';
import { connectorObservation } from '@/lib/connectors/connector-observation';
import { protectConnectorCheckpoint } from './connector-recovery-checkpoint';
import { IN_FLIGHT_STALL_MS } from './assistant-respawn-policy';
import { MAX_PROVIDER_RETRY_DELAY_MS } from '@/lib/services/ai/provider-retry-policy';
import { isWorkflowManagedPlan } from '@/lib/services/workflow-robot/plan-ownership';
import { isIndependentGearAction } from './gear-action-policy';
import { priorSearch, searchKey } from './paid-search';
import { withSearchCharge } from '../billing/search-charge-context';
import { segmentHistory, verifyHistorySegment, type HistorySegment } from './assistant-history-segment';
import {
  assertRecoveryScope, canonicalRecoveryJson, cloneRecoveryJson, isRecord, isRecoveryStepId,
  MAX_RECOVERY_MESSAGES_BYTES, MAX_RECOVERY_RESPAWNS, parseRecoveryCheckpoint, parseRecoveryExecution,
  parseRecoverySnapshot, RecoveryError,
  type AssistantProviderRetry, type AssistantRecoveryExecution, type AssistantRecoveryScope, type AssistantRecoverySnapshot,
} from './assistant-recovery-schema';

export { RecoveryError } from './assistant-recovery-schema';
export type {
  AssistantRecoveryExecution, AssistantRecoveryScope, AssistantRecoverySnapshot, RecoveryErrorCode,
} from './assistant-recovery-schema';

const ACTION_COLUMNS = 'id,instance_id,site_id,user_id,log_type,trusted_user_action,details,created_at,message';
const MAX_ACTION_DETAILS_BYTES = 4 * 1024 * 1024;
type Action = { details: Record<string, unknown>; createdAt?: string; message?: string };
type ActiveRecovery = Action & { snapshot: AssistantRecoverySnapshot };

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

async function readAction(scope: AssistantRecoveryScope, options: { admission?: AssistantRecoveryExecution; allowPaused?: boolean } = {}): Promise<Action> {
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

async function readRecovery(scope: AssistantRecoveryScope, options?: { allowPaused: boolean }): Promise<ActiveRecovery> {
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

function assertOwner(scope: AssistantRecoveryScope, snapshot: AssistantRecoverySnapshot): void {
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

async function compareAndSwap(scope: AssistantRecoveryScope, action: Action, snapshot: AssistantRecoverySnapshot): Promise<AssistantRecoverySnapshot> {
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

async function safeRecovery<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    throw new RecoveryError('storage_unavailable');
  }
}

export async function initializeAssistantRecovery(scope: AssistantRecoveryScope, execution: AssistantRecoveryExecution): Promise<string> {
  return safeRecovery(async () => {
    const frozenExecution = parseRecoveryExecution(execution);
    const action = await readAction(scope, { admission: frozenExecution });
    const nodeFingerprint = frozenExecution.instanceNodeId
      ? await captureRecoveryNodeFingerprint(scope, frozenExecution.instanceNodeId) : undefined;
    const snapshot: AssistantRecoverySnapshot = {
      version: 1, revision: randomUUID(), execution: frozenExecution, messages: [], inFlight: false, respawnCount: 0,
      ...(nodeFingerprint ? { nodeFingerprint } : {}),
    };
    if (Object.hasOwn(action.details, 'assistant_recovery')) {
      // Durable retries may initialize the same pristine state, never reset progress.
      const existing = await readRecovery(scope);
      assertOwner(scope, existing.snapshot);
      if (canonicalRecoveryJson({ ...existing.snapshot, revision: snapshot.revision }) !== canonicalRecoveryJson(snapshot)) {
        throw new RecoveryError('conflict');
      }
      return existing.snapshot.revision;
    }
    if ((scope.generation ?? 0) !== 0) throw new RecoveryError('conflict');
    return (await compareAndSwap(scope, action, snapshot)).revision;
  });
}

export async function assertAssistantRecoveryActive(scope: AssistantRecoveryScope): Promise<void> {
  return safeRecovery(async () => {
    const { snapshot } = await readRecovery(scope);
    assertOwner(scope, snapshot);
  });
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
        !active.details.native_canvas_owner_hash || active.details.ask_linked_record_ids ||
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

export async function markAssistantRecoveryInFlight(
  scope: AssistantRecoveryScope, messages?: unknown[], kind: 'turn' | 'plan' = 'turn',
  expectedRevision?: string,
): Promise<'saved' | 'paused' | {status:'begun';turnId:string}> {
  scope = { ...scope };
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (expectedRevision !== undefined && active.snapshot.revision !== expectedRevision) throw new RecoveryError('superseded');
    if (active.snapshot.inFlight || active.snapshot.requestHandoff) throw new RecoveryError('in_flight');
    const turnId = kind === 'turn' ? randomUUID() : undefined;
    if (turnId && !expectedRevision && active.snapshot.messages.length) throw new RecoveryError('superseded');
    if (active.snapshot.retryNotBefore && Date.parse(active.snapshot.retryNotBefore) > Date.now()) throw new RecoveryError('in_flight');
    if (kind === 'plan' && (active.snapshot.conversationOnly || active.snapshot.settledTurnPending ||
        active.snapshot.settledRecovery === 'evidence_only')) throw new RecoveryError('inactive');
    const { settledTurnPending: _pending, retryNotBefore: _deadline, ...snapshot } = active.snapshot;
    const now = new Date().toISOString();
    const result = await saveOwnedCheckpoint(scope, active, () => ({ ...snapshot,
      ...(turnId && { turnId }),
      ...(messages && projectCheckpoint({ messages }, active.snapshot.execution)), inFlight: true,
      inFlightSince: now, inFlightKind: kind, lastActivityAt: now, toolObservations: [] }));
    return result === 'saved' && turnId ? { status:'begun' as const, turnId } : result;
  });
}

/** A settled failed model turn is retryable only when no tool could have run.
 * Never discard observations or use this to unlock a timed-out/live worker.
 */
export async function releaseFailedAssistantTurn(scope: AssistantRecoveryScope, retryAt?: number): Promise<'released' | 'unconfirmed'> {
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (retryAt !== undefined && (!Number.isFinite(retryAt) || retryAt - Date.now() > MAX_PROVIDER_RETRY_DELAY_MS)) {
      throw new RecoveryError('invalid_state');
    }
    if (!active.snapshot.inFlight || active.snapshot.inFlightKind !== 'turn' || active.snapshot.stepRetry ||
        active.snapshot.settledRecovery || active.snapshot.restrictedTurnEvidence ||
        active.snapshot.execution.catalogUserSession || active.snapshot.execution.connectorIdHint ||
        active.snapshot.execution.instanceNodeId ||
        !Array.isArray(active.snapshot.toolObservations) || active.snapshot.toolObservations.length ||
        (active.snapshot.execution.expectedResultsAmount ?? 1) !== 1 ||
        !active.snapshot.messages.length) throw new RecoveryError('in_flight');
    const { inFlightSince: _started, inFlightKind: _kind, turnId: _turn, turnDispatched: _spent, toolObservations: _tools, ...snapshot } = active.snapshot;
    // A lost reply is not a failed turn. Reconcile only this release, with a
    // fixed revision and deadline; never retry the operation that requested it.
    try {
      await safeRecovery(() => persistCheckpoint(scope, active, { ...active.details, assistant_recovery: {
        ...snapshot, revision: randomUUID(), inFlight: false, lastActivityAt: new Date().toISOString(),
        ...(retryAt !== undefined ? { retryNotBefore: new Date(retryAt).toISOString() } : {}),
      } }));
    } catch (error) {
      if (error instanceof RecoveryError && error.code === 'storage_unavailable') return 'unconfirmed';
      throw error;
    }
    return 'released';
  });
}

function projectCheckpoint(input: unknown, execution: AssistantRecoveryExecution): CheckpointInput & { restrictedTurnEvidence?: true } {
  // Keep JSON shape and byte budgets on both sides of the privacy projection.
  const frozen = parseRecoveryCheckpoint(input, false);
  return protectConnectorCheckpoint(frozen, execution.catalogUserSession === true)
    ? { ...frozen, restrictedTurnEvidence: true as const } : frozen;
}

function ownedDetails(active: ActiveRecovery, snapshot: AssistantRecoverySnapshot): Record<string, unknown> {
  const next = parseRecoverySnapshot({ ...snapshot, revision: randomUUID() });
  return cloneRecoveryJson({ ...active.details, assistant_recovery: next }, MAX_ACTION_DETAILS_BYTES, false);
}

/** A single logical write: both the body (including its new revision) and the
 * filter on the original revision stay identical even if the response is lost. */
async function persistCheckpoint(scope: AssistantRecoveryScope, active: ActiveRecovery, details: Record<string, unknown>,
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

type CheckpointInput = { messages: unknown[]; continuation?: { responseNodeIds: string[] } };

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
async function saveOwnedCheckpoint(scope: AssistantRecoveryScope, active: ActiveRecovery, build: () => AssistantRecoverySnapshot,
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

/** Reports a pause only when the exact owner-fenced rejection write is confirmed. */
export async function checkpointAssistantRecovery(
  scope: AssistantRecoveryScope,
  checkpoint: CheckpointInput & { requestHandoff?: true },
  confirmedTurn?: (revision: string, window?: unknown[]) => void,
): Promise<'saved' | 'paused'> {
  try {
    // Snapshot caller-owned identity before the first await, just as the write
    // body and old revision are pinned before the first CAS.
    scope = { ...scope };
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (active.snapshot.requestHandoff || (checkpoint.requestHandoff && !scope.turnId)) throw new RecoveryError('superseded');
    // Allow a pristine historical bootstrap, not an unfenced overwrite of an
    // already acknowledged revision, a plan lock or an outstanding retry.
    if ((!active.snapshot.inFlight && (confirmedTurn || active.snapshot.messages.length || active.snapshot.lastActivityAt)) ||
        (active.snapshot.inFlight && active.snapshot.inFlightKind !== 'turn') ||
        active.snapshot.stepRetry?.state === 'permitted') throw new RecoveryError('superseded');
    return await saveOwnedCheckpoint(scope, active, () => {
      // Bound the incoming window plus a physical chunk, not the logical
      // task. Privacy projection must precede both archive and active writes.
      const messages = cloneRecoveryJson(checkpoint.messages, MAX_RECOVERY_MESSAGES_BYTES * 2, false);
      if (!Array.isArray(messages)) throw new RecoveryError('invalid_state');
      const frozen = { messages, ...(checkpoint.continuation !== undefined ? { continuation: checkpoint.continuation } : {}) };
      const restricted = protectConnectorCheckpoint(frozen, active.snapshot.execution.catalogUserSession === true);
      const { inFlightSince: _started, inFlightKind: _kind, turnId: _turn, turnDispatched: _spent, toolObservations: _tools, stepRetry: _retry,
        retryNotBefore: _deadline, ...snapshot } = active.snapshot;
      if (checkpoint.requestHandoff && (restricted || snapshot.restrictedTurnEvidence || _tools?.some(needsRestrictedEvidence))) {
        throw new RecoveryError('private_context_unavailable');
      }
      return { ...snapshot, ...frozen,
        ...(checkpoint.requestHandoff && { requestHandoff: true as const }),
        ...((restricted || _tools?.some(needsRestrictedEvidence)) && { restrictedTurnEvidence: true as const }),
        inFlight: false, lastActivityAt: new Date().toISOString() };
    }, confirmedTurn);
  } catch (error) {
    if (!(error instanceof RecoveryError)) throw new RecoveryError('storage_unavailable');
    if (['conflict', 'inactive', 'missing'].includes(error.code)) throw new RecoveryError('superseded');
    throw error;
  }
}

/** Two physical deliveries can both carry attempt=1. Only a positive CAS
 * response authorizes dispatch. Never infer ownership from a matching reread. */
export async function claimAssistantTurnDispatch(scope: AssistantRecoveryScope): Promise<void> {
  scope = { ...scope };
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (!scope.turnId || active.snapshot.turnDispatched || active.snapshot.stepRetry ||
        active.snapshot.inFlightKind !== 'turn') throw new RecoveryError('in_flight');
    await compareAndSwap(scope, active, { ...active.snapshot, turnDispatched: true, lastActivityAt:new Date().toISOString() });
  });
}

function retryDeadline(timestamp: number): string {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp - Date.now() > MAX_PROVIDER_RETRY_DELAY_MS) {
    throw new RecoveryError('invalid_state');
  }
  return new Date(timestamp).toISOString();
}

function permitsStepRetry(snapshot: AssistantRecoverySnapshot): boolean {
  return snapshot.inFlight && snapshot.inFlightKind === 'turn' && snapshot.messages.length > 0 &&
    snapshot.toolObservations?.length === 0 && !snapshot.restrictedTurnEvidence && !snapshot.settledRecovery &&
    !snapshot.execution.instanceNodeId && (snapshot.execution.expectedResultsAmount ?? 1) === 1;
}

/** Unlike a takeover, a native step retry retains the admitted workflow, private
 * bindings, generation and in-flight fence. The caller establishes pre-effect
 * rejection; lack of observations alone is never authority to replay a crash. */
export async function permitAssistantStepRetry(scope: AssistantRecoveryScope, stepId: string, retryNotBefore: number,
  provider?: AssistantProviderRetry): Promise<boolean> {
  scope = { ...scope };
  if (provider) provider = { ...provider };
  return safeRecovery(async () => {
    if (!isRecoveryStepId(stepId)) throw new RecoveryError('invalid_state');
    const deadline = retryDeadline(retryNotBefore);
    const active = await readRecovery(scope);
    const { snapshot } = active;
    assertOwner(scope, snapshot);
    if (!permitsStepRetry(snapshot)) return false;
    const previous = snapshot.stepRetry;
    if (previous) {
      // Only the next ordinal of the same window may replace a spent permit.
      // A detached explanation may never become a tool-capable retry.
      if (previous.state !== 'consumed' || previous.stepId !== stepId || !previous.provider || !provider ||
          previous.provider.startedAt !== provider.startedAt || previous.provider.attempt + 1 !== provider.attempt ||
          (previous.provider.explanationOnly && !provider.explanationOnly)) return false;
    } else if (provider && provider.attempt !== 1) return false;
    // Legacy stall observers (including session-required pause) consult activity,
    // not just retryNotBefore. A scheduled sleep is not an abandoned worker.
    await persistCheckpoint(scope, active, ownedDetails(active, { ...snapshot, stepRetry: { stepId, state: 'permitted', ...(provider && { provider }) },
      retryNotBefore: deadline, lastActivityAt: new Date(Math.max(Date.now(), retryNotBefore)).toISOString() }));
    return true;
  });
}

/** A matching future permit is still outstanding. Never consume it early,
 * or confuse it with a missing/spent permit after an SDK redelivery. */
export async function consumeAssistantStepRetry(scope: AssistantRecoveryScope, stepId: string, attempt = 1):
  Promise<'consumed' | 'unavailable' | { waitUntil: number } | { provider: AssistantProviderRetry }> {
  scope = { ...scope };
  return safeRecovery(async () => {
    if (!isRecoveryStepId(stepId)) throw new RecoveryError('invalid_state');
    const active = await readRecovery(scope);
    const { retryNotBefore, ...snapshot } = active.snapshot;
    assertOwner(scope, snapshot);
    if (!permitsStepRetry(snapshot) || snapshot.stepRetry?.state !== 'permitted' || snapshot.stepRetry.stepId !== stepId ||
        (snapshot.stepRetry.provider?.attempt ?? 1) !== attempt || !retryNotBefore) return 'unavailable';
    const deadline = Date.parse(retryNotBefore);
    if (deadline > Date.now()) return { waitUntil: deadline };
    // A lost response or concurrent delivery cannot reuse this ordinal.
    await persistCheckpoint(scope, active, ownedDetails(active, { ...snapshot, stepRetry: { ...snapshot.stepRetry, state: 'consumed' },
      lastActivityAt: new Date().toISOString() }));
    return snapshot.stepRetry.provider ? { provider: snapshot.stepRetry.provider } : 'consumed';
  });
}

function needsRestrictedEvidence(observation: RecoveryToolObservation): boolean {
  if (observationHasUnknownToolEffect(observation)) return true;
  const projection = connectorObservation(observation.name, observation.args, observation.result);
  // A redacted private call/unknown target is not re-executable evidence. A
  // native effect with no confirmed return can also have already committed.
  return projection ? projection.action === 'call' || projection.action === 'connector' : observation.outcome !== 'returned';
}

export type SettledTurnRecovery =
  | ({ status: 'ready'; interruptionContext: string; evidenceOnly: boolean; revision?: string } & CheckpointInput)
  | { status: 'superseded' | 'unconfirmed' | 'paused' | 'checkpoint_rejected' };

/** Only the workflow that observed a *settled* step failure calls this. This is
 * not stale-worker recovery: never take a lease, infer an original prompt from
 * history, import sibling log rows, or start another generation. */
export async function recoverSettledAssistantTurn(scope: AssistantRecoveryScope, retryNotBefore?: number, forceEvidenceOnly = false): Promise<SettledTurnRecovery> {
  try {
    scope = { ...scope };
    const active = await readRecovery(scope, { allowPaused: true });
    const { snapshot } = active;
    assertOwner(scope, snapshot);
    if (active.details.status === 'paused') return { status: active.details.recovery_pause_reason === 'checkpoint_rejected' ? 'checkpoint_rejected' : 'paused' };
    if (!snapshot.inFlight || snapshot.inFlightKind !== 'turn' || snapshot.stepRetry?.state === 'permitted') return { status: 'unconfirmed' };
    if (snapshot.settledRecovery) return { status: 'paused' }; // budget exhausted; caller persists terminal pause
    const deadline = retryNotBefore === undefined ? undefined : retryDeadline(retryNotBefore);
    // Validate/project the stored pre-turn checkpoint, not the live failure or
    // a synthetic tool reply. Older malformed/incomplete turns stay fenced.
    const original = projectCheckpoint({ messages: snapshot.messages,
      ...(snapshot.continuation && { continuation: snapshot.continuation }) }, snapshot.execution);
    if (!original.messages.length || !snapshot.toolObservations) return { status: 'unconfirmed' };
    const evidenceOnly = forceEvidenceOnly === true || !!snapshot.execution.instanceNodeId || !!snapshot.restrictedTurnEvidence ||
      !!original.restrictedTurnEvidence || (snapshot.execution.expectedResultsAmount ?? 1) > 1 || snapshot.toolObservations.some(needsRestrictedEvidence);
    const interruptionContext = mergeInterruptedRecoveryContext(snapshot.interruptionContext, buildInterruptedRecoveryContext(snapshot.toolObservations));
    const { inFlightSince: _started, inFlightKind: _kind, turnId: _turn, turnDispatched: _spent, toolObservations: _tools, stepRetry: _retry,
      retryNotBefore: _priorDeadline, ...preserved } = snapshot;
    let revision: string | undefined;
    const saved = await saveOwnedCheckpoint(scope, active, () => ({ ...preserved, ...original, inFlight: false,
      lastActivityAt: new Date().toISOString(), interruptionContext, settledRecovery: evidenceOnly ? 'evidence_only' : 'context',
      settledTurnPending: true, ...(deadline && Date.parse(deadline) > Date.now() && { retryNotBefore: deadline }) }),
      value => { revision = value; });
    if (saved === 'paused') return { status: 'checkpoint_rejected' };
    return { status: 'ready', messages: original.messages, ...(original.continuation && { continuation: original.continuation }),
      interruptionContext, evidenceOnly, ...(scope.turnId && { revision }) };
  } catch (error) {
    if (error instanceof RecoveryError && ['inactive', 'superseded', 'conflict', 'missing', 'context_changed'].includes(error.code)) return { status: 'superseded' };
    return { status: 'unconfirmed' };
  }
}

/** Persist bounded evidence before/after an effect, without claiming it is a checkpoint. */
export async function runAssistantRecoveryTool<T>(
  scope: AssistantRecoveryScope, name: string, args: unknown, execute: () => Promise<T>, ownerConnectorContext = false,
): Promise<T> {
  scope = { ...scope };
  const subject = ownerConnectorContext ? { name:'tools', args:{private_arguments:true} } : {name,args};
  const observation = summarizeRecoveryTool({ ...subject, outcome: 'unknown', observedAt: new Date().toISOString() });
  let search = !ownerConnectorContext ? searchKey(name, args) : undefined;
  const prior = await safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (!active.snapshot.inFlight || active.snapshot.stepRetry?.state === 'permitted' ||
        active.snapshot.settledRecovery === 'evidence_only') throw new RecoveryError('inactive');
    // Plan/workflow steps have distinct receipts and freshness scopes even when
    // they share a parent user action. Still journal their effects here.
    if (active.snapshot.inFlightKind === 'plan') search = undefined;
    if (search && active.snapshot.searches?.[search]) return active.snapshot.searches[search];
    const observations = active.snapshot.toolObservations ?? [];
    // Retain a conservative restriction when an earlier effect ages out of the
    // diagnostic ring. For the new start, its outcome may yet be confirmed.
    const evictsRestricted = observations.length >= 8 && needsRestrictedEvidence(observations[0]);
    await compareAndSwap(scope, active, { ...active.snapshot, lastActivityAt: observation.observedAt,
      ...(search && { searches: { ...active.snapshot.searches, [search]: 'started' as const } }),
      ...(evictsRestricted && { restrictedTurnEvidence: true }), toolObservations: [...observations.slice(-7), observation] });
  });
  if (prior) return priorSearch(prior) as T;
  let result: T | undefined;
  let failure: unknown;
  let threw = false;
  try {
    result = await (search ? withSearchCharge({siteId:scope.siteId,instanceId:scope.instanceId,
      userId:scope.userId,actionId:scope.userMessageLogId},search,execute) : execute());
  }
  catch (error) { threw = true; failure = error; }
  // A native router can catch a post-dispatch exception and return normally.
  // Capture control fields at return, before any await, lossy summary or privacy
  // projection. Only this boolean may survive for a private result.
  const reportedUnknownEffect = !threw && hasUnknownToolEffect(result, name, args);
  await safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    const observations = active.snapshot.toolObservations ?? [];
    if (canonicalRecoveryJson(observations.at(-1)) !== canonicalRecoveryJson(observation)) throw new RecoveryError('conflict');
    const completed = summarizeRecoveryTool({ ...subject, outcome: threw ? 'threw' : 'returned',
      result: ownerConnectorContext ? undefined : threw ? failure : result, observedAt: new Date().toISOString() });
    if (!threw) completed.reportedUnknownEffect = reportedUnknownEffect;
    const searches = search && active.snapshot.searches;
    if (search && searches && !threw && isRecord(result)) {
      if (result.executed === false && result.effectStarted === false) delete searches[search];
      else if (result.success === true && !reportedUnknownEffect) searches[search] = 'confirmed';
    }
    await compareAndSwap(scope, active, { ...active.snapshot, lastActivityAt: completed.observedAt,
      ...(reportedUnknownEffect && { uncertainToolEffect: true, restrictedTurnEvidence: true }),
      toolObservations: [...observations.slice(0, -1), completed] });
  });
  if (threw) throw failure;
  return result!;
}

async function interruptedContext(scope: AssistantRecoveryScope, active: ActiveRecovery): Promise<string> {
  const since = active.snapshot.inFlightSince ?? active.createdAt;
  if (!since || !Number.isFinite(Date.parse(since))) throw new RecoveryError('in_flight');
  if (isIndependentGearAction(active.details)) {
    // Concurrent conversation logs are context, not this worker's heartbeat or
    // execution receipts. Every guarded effect records its own durable observation.
    const activity = [since, active.snapshot.lastActivityAt,
      ...(active.snapshot.toolObservations ?? []).map(tool => tool.observedAt)]
      .filter((value): value is string => value !== undefined).map(value => Date.parse(value));
    if (activity.some(time => !Number.isFinite(time)) || Date.now() - Math.max(...activity) < IN_FLIGHT_STALL_MS) {
      throw new RecoveryError('in_flight');
    }
    return buildInterruptedRecoveryContext(active.snapshot.toolObservations ?? [], []);
  }
  const [latest, tools] = await Promise.all([
    supabaseAdmin.from('instance_logs').select('created_at,details')
      .eq('instance_id', scope.instanceId).eq('site_id', scope.siteId).gte('created_at', since)
      .in('log_type', ['user_action', 'agent_action', 'thinking', 'tool_call', 'infrastructure'])
      .order('created_at', { ascending: false }).limit(10),
    supabaseAdmin.from('instance_logs').select('created_at,log_type,tool_name,tool_args,tool_result,message')
      .eq('instance_id', scope.instanceId).eq('site_id', scope.siteId).gte('created_at', since)
      .eq('log_type', 'tool_call').order('created_at', { ascending: false }).limit(5),
  ]);
  if (latest.error || tools.error) throw new RecoveryError('conflict');
  const activity = [since, active.snapshot.lastActivityAt, ...(latest.data ?? [])
    .flatMap(row => [row.created_at, row.details?.last_activity_at])]
    .filter((value): value is string => value !== undefined && value !== null).map(value => Date.parse(value));
  if (activity.some(time => !Number.isFinite(time)) || Date.now() - Math.max(...activity) < IN_FLIGHT_STALL_MS) {
    throw new RecoveryError('in_flight');
  }
  return buildInterruptedRecoveryContext(active.snapshot.toolObservations ?? [], tools.data ?? []);
}

// A respawn no longer has the original interactive admission. Inspect the
// trusted action itself, not the synthetic continuation prompt or transcript.
function guardRecordAskResume(active: ActiveRecovery) {
  if (!active.snapshot.execution.instanceNodeId && active.snapshot.execution.callerSource === 'interactive' && active.message) {
    requireFreshRecordAsk(askRecordSourceIds(active.message));
  }
}

/** Narrow a claimed checkpoint after all admission/lease checks. Older workers
 * may already have acquired a lease before the restriction was persisted. */
function claimedTurnEvidence(snapshot: AssistantRecoverySnapshot, messages = snapshot.messages, interruptionContext = snapshot.interruptionContext) {
  const checkpoint = projectCheckpoint({ messages, ...(snapshot.continuation && { continuation: snapshot.continuation }) }, snapshot.execution);
  const restricted = snapshot.settledRecovery === 'evidence_only' || snapshot.restrictedTurnEvidence ||
    checkpoint.restrictedTurnEvidence || snapshot.toolObservations?.some(needsRestrictedEvidence) ||
    interruptedContextHasUnknownToolEffect(interruptionContext);
  if (!restricted) return { ...checkpoint, ...(interruptionContext && { interruptionContext }) };
  return { ...checkpoint, settledRecovery: 'evidence_only' as const,
    interruptionContext: interruptionContext ?? buildInterruptedRecoveryContext(snapshot.toolObservations ?? []) };
}

export interface AssistantRecoveryClaimOptions {
  allowStaleInFlight: boolean; conversationOnly?: boolean;
  /** Revision observed by the independent Gear maintenance scan (not a workflow retry). */
  expectedRevision?: string;
}

export async function claimAssistantRecovery(scope: AssistantRecoveryScope, options?: AssistantRecoveryClaimOptions): Promise<{
  snapshot: AssistantRecoverySnapshot;
  resumeToken: string;
}> {
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    if (active.snapshot.lease_token) throw new RecoveryError('conflict');
    // A prepared same-run handoff isn't a successful turn checkpoint. Private
    // admission also cannot migrate to a new workflow after a settled failure.
    if (active.snapshot.requestHandoff || active.snapshot.settledTurnPending || (active.snapshot.settledRecovery &&
        (active.snapshot.execution.catalogUserSession || active.snapshot.execution.connectorIdHint))) throw new RecoveryError('in_flight');
    if (options?.expectedRevision !== undefined && options.expectedRevision !== active.snapshot.revision) {
      throw new RecoveryError('conflict');
    }
    if (options?.allowStaleInFlight && isIndependentGearAction(active.details)) {
      // The observer selected this revision before reading the full transcript.
      // Never take a fresh checkpoint, even when the worker has finished its
      // model turn (inFlight=false). The write CAS covers progress after this read.
      if (!options.expectedRevision) throw new RecoveryError('conflict');
      const lastActivity = Date.parse(active.snapshot.lastActivityAt ?? '');
      if (!Number.isFinite(lastActivity) || Date.now() - lastActivity < IN_FLIGHT_STALL_MS) {
        throw new RecoveryError('in_flight');
      }
    }
    guardRecordAskResume(active);
    // A workflow-directed retry pins its generation through the claim CAS.
    if (scope.generation !== undefined) assertOwner(scope, active.snapshot);
    // Neither a stale in-flight turn nor a release from an older retry step is
    // proof that a new workflow can answer without the original connector access.
    if ((active.snapshot.execution.catalogUserSession || active.snapshot.execution.connectorIdHint) &&
        (active.snapshot.inFlight || active.snapshot.retryNotBefore)) throw new RecoveryError('in_flight');
    if (active.snapshot.retryNotBefore && Date.parse(active.snapshot.retryNotBefore) > Date.now()) {
      throw new RecoveryError('in_flight');
    }
    if (options?.conversationOnly && !active.snapshot.conversationOnly) {
      // The cron hint is not authority: re-read the phase and managed plan here.
      if (active.snapshot.inFlightKind !== 'turn' || active.snapshot.execution.instanceNodeId) {
        throw new RecoveryError('invalid_state');
      }
      const { data: plan, error } = await supabaseAdmin.from('instance_plans').select('metadata')
        .eq('instance_id', scope.instanceId).eq('site_id', scope.siteId)
        .in('status', ['pending', 'in_progress', 'active', 'paused'])
        .order('updated_at', { ascending: false }).limit(1).maybeSingle();
      if (error) throw new RecoveryError('conflict');
      if (!plan || isWorkflowManagedPlan(plan) || typeof plan.metadata?.requirement_id !== 'string') {
        throw new RecoveryError('invalid_state');
      }
    }
    if (active.snapshot.inFlight && (!options?.allowStaleInFlight || active.snapshot.inFlightKind === 'plan' ||
        active.snapshot.execution.instanceNodeId)) {
      throw new RecoveryError('in_flight');
    }
    if (active.snapshot.inFlight && !active.snapshot.inFlightKind) {
      // Legacy checkpoints do not distinguish a model turn from plan execution.
      const plans = await supabaseAdmin.from('instance_plans').select('id')
        .eq('instance_id', scope.instanceId).eq('site_id', scope.siteId)
        .in('status', ['pending', 'in_progress', 'active', 'paused']).limit(1);
      if (plans.error) throw new RecoveryError('conflict');
      if (plans.data?.length) throw new RecoveryError('in_flight');
    }
    if (active.snapshot.respawnCount >= MAX_RECOVERY_RESPAWNS) throw new RecoveryError('limit');
    if (active.snapshot.execution.instanceNodeId &&
        ((active.snapshot.execution.expectedResultsAmount ?? 1) > 1 ||
         active.snapshot.continuation?.responseNodeIds.length !== 1)) throw new RecoveryError('invalid_state');
    const interruptionContext = active.snapshot.inFlight ? await interruptedContext(scope, active) : undefined;
    const messages = active.snapshot.messages.length ? active.snapshot.messages
      : interruptionContext && active.message ? parseRecoveryCheckpoint({ messages: [{ role: 'user', content: active.message }] }).messages : [];
    if (!messages.length) throw new RecoveryError('missing');
    const resumeToken = randomUUID();
    const { stepRetry: _oldStep, turnId: _abandoned, turnDispatched: _spent, ...snapshotForClaim } = active.snapshot;
    const snapshot = await compareAndSwap(scope, active, {
      ...snapshotForClaim, ...claimedTurnEvidence(active.snapshot, messages,
        interruptionContext ? mergeInterruptedRecoveryContext(active.snapshot.interruptionContext, interruptionContext) : active.snapshot.interruptionContext),
      inFlight: false,
      ...(options?.conversationOnly ? { conversationOnly: true as const } : {}),
      lastActivityAt: new Date().toISOString(), respawnCount: active.snapshot.respawnCount + 1, lease_token: resumeToken,
    });
    return { snapshot, resumeToken };
  });
}

export async function loadAssistantRecovery(scope: AssistantRecoveryScope, resumeToken: string): Promise<AssistantRecoverySnapshot> {
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    if (!resumeToken || active.snapshot.lease_token !== resumeToken) throw new RecoveryError('conflict');
    guardRecordAskResume(active);
    if (active.snapshot.inFlight) throw new RecoveryError('in_flight');
    const { lease_token: _consumed, ...snapshot } = active.snapshot;
    return compareAndSwap(scope, active, { ...snapshot, ...claimedTurnEvidence(snapshot) });
  });
}