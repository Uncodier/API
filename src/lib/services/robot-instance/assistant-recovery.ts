import { randomUUID } from 'node:crypto';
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
import { priorSearch, searchCallKey, searchKey } from './paid-search';
import { withSearchCharge } from '../billing/search-charge-context';
import { canonicalRecoveryJson, cloneRecoveryJson, isRecord, isRecoveryStepId, MAX_RECOVERY_MESSAGES_BYTES, MAX_RECOVERY_RESPAWNS, parseRecoveryCheckpoint, parseRecoveryExecution, RecoveryError, type AssistantProviderRetry, type AssistantRecoveryExecution, type AssistantRecoveryScope, type AssistantRecoverySnapshot } from './assistant-recovery-schema';
import { type ActiveRecovery, readAction, readRecovery, assertOwner, compareAndSwap, safeRecovery, projectCheckpoint, ownedDetails, persistCheckpoint, type CheckpointInput, saveOwnedCheckpoint, guardRecordAskResume } from './assistant-recovery-store';
export { readAssistantHistorySegment } from './assistant-recovery-store';
export { consumeRequestHandoff } from './assistant-ownership';

export { RecoveryError } from './assistant-recovery-schema';
export type {
  AssistantRecoveryExecution, AssistantRecoveryScope, AssistantRecoverySnapshot, RecoveryErrorCode,
} from './assistant-recovery-schema';

function pendingAskInference(snapshot: AssistantRecoverySnapshot) {
  return snapshot.review?.status === 'running' || snapshot.objective?.status === 'running';
}

function hasReviewMarker(messages:unknown[]) {
  const tail=messages.at(-1);
  return !!tail && typeof tail==='object' && 'name' in tail && tail.name==='ask_review_pending_v1';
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

export async function markAssistantRecoveryInFlight(
  scope: AssistantRecoveryScope, messages?: unknown[], kind: 'turn' | 'plan' = 'turn',
  expectedRevision?: string,
): Promise<'saved' | 'paused' | {status:'begun';turnId:string}> {
  scope = { ...scope };
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (expectedRevision !== undefined && active.snapshot.revision !== expectedRevision) throw new RecoveryError('superseded');
    if (active.snapshot.inFlight || active.snapshot.requestHandoff || pendingAskInference(active.snapshot) || active.snapshot.askDelivery) throw new RecoveryError('in_flight');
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
    if (pendingAskInference(active.snapshot) || active.snapshot.askDelivery || !active.snapshot.inFlight || active.snapshot.inFlightKind !== 'turn' || active.snapshot.stepRetry ||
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
    if (pendingAskInference(active.snapshot) || active.snapshot.requestHandoff || (checkpoint.requestHandoff && !scope.turnId)) throw new RecoveryError('superseded');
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
        retryNotBefore: _deadline, askReviewPending: _pendingReview, ...snapshot } = active.snapshot;
      if (checkpoint.requestHandoff && (restricted || snapshot.restrictedTurnEvidence || _tools?.some(needsRestrictedEvidence))) {
        throw new RecoveryError('private_context_unavailable');
      }
      return { ...snapshot, ...frozen,
        ...(snapshot.execution.askReview && hasReviewMarker(messages) && {askReviewPending:true as const}),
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
    !pendingAskInference(snapshot) && !snapshot.askDelivery && !hasReviewMarker(snapshot.messages) &&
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
    // A lost review reply is not permission to run the original executor
    // with its unaccepted candidate or to make another potentially paid call.
    if (pendingAskInference(snapshot) || snapshot.askDelivery || hasReviewMarker(snapshot.messages)) return {status:'paused'};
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
  const query = !ownerConnectorContext ? searchKey(name, args) : undefined;
  let search = query && searchCallKey(query);
  const prior = await safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (!active.snapshot.inFlight || active.snapshot.stepRetry?.state === 'permitted' || pendingAskInference(active.snapshot) ||
        active.snapshot.askDelivery || hasReviewMarker(active.snapshot.messages) ||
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
    result = await (search && query ? withSearchCharge({siteId:scope.siteId,instanceId:scope.instanceId,
      userId:scope.userId,actionId:scope.userMessageLogId},query,execute) : execute());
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
    if (pendingAskInference(active.snapshot) || active.snapshot.askDelivery ||
        (active.snapshot.inFlight && hasReviewMarker(active.snapshot.messages))) throw new RecoveryError('in_flight');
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
