import { randomUUID } from 'node:crypto';
import { askRecordSourceIds, requireFreshRecordAsk } from './ask-record-grounding';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { captureRecoveryNodeFingerprint } from './assistant-recovery-fingerprint';
import { buildInterruptedRecoveryContext, mergeInterruptedRecoveryContext, summarizeRecoveryTool } from './assistant-recovery-context';
import { protectConnectorCheckpoint } from './connector-recovery-checkpoint';
import { IN_FLIGHT_STALL_MS } from './assistant-respawn-policy';
import { MAX_PROVIDER_RETRY_DELAY_MS } from '@/lib/services/ai/provider-retry-policy';
import { isWorkflowManagedPlan } from '@/lib/services/workflow-robot/plan-ownership';
import { isIndependentGearAction } from './gear-action-policy';
import {
  assertRecoveryScope, canonicalRecoveryJson, cloneRecoveryJson, isRecord,
  MAX_RECOVERY_RESPAWNS, parseRecoveryCheckpoint, parseRecoveryExecution,
  parseRecoverySnapshot, RecoveryError,
  type AssistantRecoveryExecution, type AssistantRecoveryScope, type AssistantRecoverySnapshot,
} from './assistant-recovery-schema';

export { RecoveryError } from './assistant-recovery-schema';
export type {
  AssistantRecoveryExecution, AssistantRecoveryScope, AssistantRecoverySnapshot, RecoveryErrorCode,
} from './assistant-recovery-schema';

const ACTION_COLUMNS = 'id,instance_id,site_id,user_id,log_type,trusted_user_action,details,created_at,message';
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
  if (error) throw new RecoveryError('conflict');
  if (!data?.length || data[0].id !== scope.userMessageLogId) throw new RecoveryError('inactive');
}

async function readAction(scope: AssistantRecoveryScope, initializing = false, admission?: AssistantRecoveryExecution): Promise<Action> {
  assertRecoveryScope(scope);
  const { data, error } = await scopedAction(scope).maybeSingle();
  if (error) throw new RecoveryError('conflict');
  if (!data || data.id !== scope.userMessageLogId || data.instance_id !== scope.instanceId ||
      data.site_id !== scope.siteId || data.user_id !== scope.userId ||
      data.log_type !== 'user_action' || data.trusted_user_action !== true) throw new RecoveryError('missing');
  if (data.details !== null && !isRecord(data.details)) throw new RecoveryError('invalid_state');
  const originalDetails = cloneRecoveryJson(data.details, 4 * 1024 * 1024, false);
  const details: Record<string, unknown> = originalDetails ?? {};
  if (details.status !== 'running' && !(initializing && !Object.hasOwn(details, 'status'))) {
    throw new RecoveryError('inactive');
  }
  // Before a checkpoint exists, only the server workflow's Gear/direct admission
  // may bind independence. A mutable metadata flag cannot authorize another host.
  const admissionDetails = initializing && admission && !Object.hasOwn(details, 'assistant_recovery')
    ? { ...details, assistant_recovery: { execution: admission } } : details;
  await assertLatest(scope, admissionDetails);
  return { details, createdAt: data.created_at, message: data.message };
}

async function readRecovery(scope: AssistantRecoveryScope): Promise<ActiveRecovery> {
  const action = await readAction(scope);
  if (!Object.hasOwn(action.details, 'assistant_recovery')) throw new RecoveryError('missing');
  const snapshot = parseRecoverySnapshot(action.details.assistant_recovery);
  if (snapshot.execution.instanceNodeId) {
    const fingerprint = await captureRecoveryNodeFingerprint(scope, snapshot.execution.instanceNodeId);
    if (fingerprint !== snapshot.nodeFingerprint) throw new RecoveryError('context_changed');
    // A cancellation/new action during the multi-query fingerprint read must not be overlooked.
    const current = await readAction(scope);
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
}

async function compareAndSwap(scope: AssistantRecoveryScope, action: Action, snapshot: AssistantRecoverySnapshot): Promise<AssistantRecoverySnapshot> {
  const next = { ...snapshot, revision: randomUUID() };
  const details = { ...action.details, status: 'running', assistant_recovery: next };
  await assertLatest(scope, details);
  let query = supabaseAdmin.from('instance_logs').update({ details })
    .eq('id', scope.userMessageLogId).eq('instance_id', scope.instanceId)
    .eq('site_id', scope.siteId).eq('user_id', scope.userId)
    .eq('log_type', 'user_action').eq('trusted_user_action', true);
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
    throw new RecoveryError('conflict');
  }
}

export async function initializeAssistantRecovery(scope: AssistantRecoveryScope, execution: AssistantRecoveryExecution): Promise<void> {
  return safeRecovery(async () => {
    const frozenExecution = parseRecoveryExecution(execution);
    const action = await readAction(scope, true, frozenExecution);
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
      return;
    }
    if ((scope.generation ?? 0) !== 0) throw new RecoveryError('conflict');
    await compareAndSwap(scope, action, snapshot);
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
): Promise<void> {
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (active.snapshot.inFlight) throw new RecoveryError('in_flight');
    if (active.snapshot.conversationOnly && kind === 'plan') throw new RecoveryError('inactive');
    const now = new Date().toISOString();
    const checkpoint = messages ? parseRecoveryCheckpoint({ messages }) : undefined;
    if (checkpoint) protectConnectorCheckpoint(checkpoint, active.snapshot.execution.catalogUserSession === true);
    await compareAndSwap(scope, active, { ...active.snapshot, ...checkpoint, inFlight: true,
      inFlightSince: now, inFlightKind: kind, lastActivityAt: now, toolObservations: [] });
  });
}

/** A settled failed model turn is retryable only when no tool could have run.
 * Never discard observations or use this to unlock a timed-out/live worker.
 */
export async function releaseFailedAssistantTurn(scope: AssistantRecoveryScope, retryAt?: number): Promise<void> {
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (retryAt !== undefined && (!Number.isFinite(retryAt) || retryAt - Date.now() > MAX_PROVIDER_RETRY_DELAY_MS)) {
      throw new RecoveryError('invalid_state');
    }
    if (!active.snapshot.inFlight || active.snapshot.inFlightKind !== 'turn' ||
        active.snapshot.execution.catalogUserSession || active.snapshot.execution.connectorIdHint ||
        active.snapshot.execution.instanceNodeId ||
        !Array.isArray(active.snapshot.toolObservations) || active.snapshot.toolObservations.length ||
        (active.snapshot.execution.expectedResultsAmount ?? 1) !== 1 ||
        !active.snapshot.messages.length) throw new RecoveryError('in_flight');
    const { inFlightSince: _started, inFlightKind: _kind, toolObservations: _tools, ...snapshot } = active.snapshot;
    await compareAndSwap(scope, active, { ...snapshot, inFlight: false, lastActivityAt: new Date().toISOString(),
      ...(retryAt !== undefined ? { retryNotBefore: new Date(retryAt).toISOString() } : {}) });
  });
}

export async function checkpointAssistantRecovery(
  scope: AssistantRecoveryScope,
  checkpoint: { messages: unknown[]; continuation?: { responseNodeIds: string[] } },
): Promise<void> {
  return safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    const frozen = parseRecoveryCheckpoint({
      messages: checkpoint.messages,
      ...(checkpoint.continuation !== undefined ? { continuation: checkpoint.continuation } : {}),
    });
    protectConnectorCheckpoint(frozen, active.snapshot.execution.catalogUserSession === true);
    // Interrupted evidence remains until the action ends, including across another respawn.
    const { inFlightSince: _started, inFlightKind: _kind, toolObservations: _tools, ...snapshot } = active.snapshot;
    await compareAndSwap(scope, active, { ...snapshot, ...frozen, inFlight: false, lastActivityAt: new Date().toISOString() });
  });
}

/** Persist bounded evidence before/after an effect, without claiming it is a checkpoint. */
export async function runAssistantRecoveryTool<T>(
  scope: AssistantRecoveryScope, name: string, args: unknown, execute: () => Promise<T>, ownerConnectorContext = false,
): Promise<T> {
  const subject = ownerConnectorContext ? { name:'tools', args:{private_arguments:true} } : {name,args};
  const observation = summarizeRecoveryTool({ ...subject, outcome: 'unknown', observedAt: new Date().toISOString() });
  await safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    if (!active.snapshot.inFlight) throw new RecoveryError('inactive');
    await compareAndSwap(scope, active, { ...active.snapshot, lastActivityAt: observation.observedAt,
      toolObservations: [...(active.snapshot.toolObservations ?? []).slice(-7), observation] });
  });
  let result: T | undefined;
  let failure: unknown;
  let threw = false;
  try { result = await execute(); }
  catch (error) { threw = true; failure = error; }
  await safeRecovery(async () => {
    const active = await readRecovery(scope);
    assertOwner(scope, active.snapshot);
    const observations = active.snapshot.toolObservations ?? [];
    if (canonicalRecoveryJson(observations.at(-1)) !== canonicalRecoveryJson(observation)) throw new RecoveryError('conflict');
    const completed = summarizeRecoveryTool({ ...subject, outcome: threw ? 'threw' : 'returned',
      result: ownerConnectorContext ? undefined : threw ? failure : result, observedAt: new Date().toISOString() });
    await compareAndSwap(scope, active, { ...active.snapshot, lastActivityAt: completed.observedAt,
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
    const snapshot = await compareAndSwap(scope, active, {
      ...active.snapshot, messages, inFlight: false,
      ...(options?.conversationOnly ? { conversationOnly: true as const } : {}),
      ...(interruptionContext ? { interruptionContext: mergeInterruptedRecoveryContext(active.snapshot.interruptionContext, interruptionContext) } : {}),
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
    return compareAndSwap(scope, active, snapshot);
  });
}