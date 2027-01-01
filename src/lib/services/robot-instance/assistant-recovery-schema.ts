import type { RecoveryToolObservation } from './assistant-recovery-context';
import { isAskLevel } from '../ai/ask-brain';
import { objectiveCheckpoint, type ObjectiveCheckpoint } from './working-objective';
import { checkpointHasUnknownToolEffect, interruptedContextHasUnknownToolEffect, observationHasUnknownToolEffect } from './assistant-recovery-tool-effect';
import { containsRecoveryDataUrl } from './recovery-data-url';
import { MAX_RESPAWNS } from './assistant-respawn-policy';
import { isAssistantExecutionMode, type AssistantExecutionMode } from '@/app/api/robots/instance/assistant/execution-mode';

export type AssistantRecoveryScope = {
  instanceId: string;
  siteId: string;
  userId: string;
  userMessageLogId: string;
  /** Workflow ownership fence. Initial executions own generation zero. */
  generation?: number;
  /** Stable only between begin and settlement. Tool observations rotate revision, not this ID. */
  turnId?: string;
};

export type AssistantRecoveryExecution = {
  /** Browser mutation of recovery details is forbidden by the identity guard migration. */
  callerSource?: 'interactive' | 'background';
  modelProfile?: 'instance-assistant';
  reasoningEffort?: import('@/lib/custom-automation/executor/types').ActOptions['reasoningEffort'];
  askReview?: 'v1' | 'v2';
  leadBulkUserSession?: true;
  catalogUserSession?: true;
  connectorIdHint?: string;
  executionRouting?: import('@/lib/services/ai/customer-routing').ExecutionRoutingReference;
  customTools: unknown[];
  useSdkTools: boolean;
  systemPrompt?: string;
  agentType?: string;
  userPhone?: string;
  instanceNodeId?: string;
  expectedResultsAmount?: number;
  contextString?: string;
  toolOverrides?: Record<string, unknown>;
  selectedSkills?: unknown;
  approvedImport?: unknown;
  /** Missing only on legacy snapshots; resume must not infer a new intent. */
  executionMode?: AssistantExecutionMode;
  /** Exact standalone plan bound by a fresh verified continuation request. */
  resumePlanId?: string;
};

export const PROVIDER_RETRY_OFFSETS_MS = [5000, 15000, 30000, 60000, 120000, 180000, 240000, 300000] as const;
export type AssistantProviderRetry = { startedAt: number; attempt: number; explanationOnly?: true };

export type AssistantRecoverySnapshot = {
  version: 1;
  /** Mandatory CAS fence; refreshed by every recovery-state write. */
  revision: string;
  execution: AssistantRecoveryExecution;
  nodeFingerprint?: string;
  messages: unknown[];
  continuation?: { responseNodeIds: string[] };
  inFlight: boolean;
  /** Optional for checkpoints written before heuristic recovery was introduced. */
  inFlightSince?: string;
  inFlightKind?: 'turn' | 'plan';
  turnId?: string;
  /** Durable worker consumed the initial admission. Retry ordinals have their own CAS. */
  turnDispatched?: true;
  /** Terminal step requested user input; protected by the recovery JSON guard. */
  waitingPlanId?: string;
  lastActivityAt?: string;
  /** Durable admission deadline; maintenance must not claim earlier. */
  retryNotBefore?: string;
  /** One use per rejected admission. Legacy binding permits cannot be renewed. */
  stepRetry?: { stepId: string; state: 'permitted' | 'consumed'; provider?: AssistantProviderRetry };
  /** A submitted private or uncertain effect can outlive the bounded observation window. */
  restrictedTurnEvidence?: true;
  /** Action-sticky: a returned tool receipt did not confirm its operational outcome. */
  uncertainToolEffect?: true;
  /** Paid search call digests scoped to this action. No query, result or account data. */
  searches?: Record<string, 'started' | 'confirmed'>;
  /** Most recent immutable segment of closed, privacy-projected batches. */
  history?: { digest: string; through: number };
  /** A clean, closed live batch offered to the admitted workflow, not to cron. */
  requestHandoff?: true;
  objective?: ObjectiveCheckpoint;
  review?: { key:string; status:'running'|'accepted'|'limited';eventId?:string } | {key:string;status:'continue';feedback:string;eventId?:string};
  askDelivery?: string;
  askReviewPending?: true;
  /** Per-action budget and restriction; preserved even across generation changes. */
  settledRecovery?: 'context' | 'evidence_only';
  /** Same-run handoff, not a completed checkpoint eligible for a new workflow. */
  settledTurnPending?: true;
  toolObservations?: RecoveryToolObservation[];
  interruptionContext?: string;
  /** Server-owned restriction: finish the conversation without executing managed work. */
  conversationOnly?: true;
  respawnCount: number;
  lease_token?: string;
};

export type RecoveryErrorCode =
  | 'inactive' | 'missing' | 'context_changed' | 'in_flight'
  | 'limit' | 'conflict' | 'invalid_state' | 'private_context_unavailable' | 'superseded' | 'storage_unavailable';

/** Safe to surface as a pause reason; never includes prompts, URLs, or DB errors. */
export class RecoveryError extends Error {
  readonly code: RecoveryErrorCode;

  constructor(code: RecoveryErrorCode) {
    super(`Assistant recovery unavailable: ${code}`);
    this.name = 'RecoveryError';
    this.code = code;
    Object.setPrototypeOf(this, RecoveryError.prototype);
  }
}

// Transcripts include full tool receipts. Keep their budget separate from the
// immutable execution configuration, and leave headroom in the 4 MiB action read.
export const MAX_RECOVERY_MESSAGES_BYTES = 2 * 1024 * 1024;
export const MAX_RECOVERY_EXECUTION_BYTES = 512 * 1024;
export const MAX_RECOVERY_SNAPSHOT_BYTES = MAX_RECOVERY_MESSAGES_BYTES + MAX_RECOVERY_EXECUTION_BYTES + 64 * 1024;
export const MAX_RECOVERY_RESPAWNS = MAX_RESPAWNS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** JSON.stringify alone silently loses functions, undefined, receipts, and non-finite values. */
export function cloneRecoveryJson<T>(value: T, maxBytes: number, rejectDataUrls = true): T {
  const ancestors = new Set<object>();
  let visited = 0;
  function visit(input: unknown, depth: number): unknown {
    if (++visited > 200_000 || depth > 64) throw new RecoveryError('invalid_state');
    if (input === null || typeof input === 'boolean') return input;
    if (typeof input === 'number' && Number.isFinite(input)) return input;
    if (typeof input === 'string') {
      if (Buffer.byteLength(input, 'utf8') > maxBytes || (rejectDataUrls && containsRecoveryDataUrl(input))) {
        throw new RecoveryError('invalid_state');
      }
      return input;
    }
    if (typeof input !== 'object' || !input || (!Array.isArray(input) && !isRecord(input))) {
      throw new RecoveryError('invalid_state');
    }
    if (ancestors.has(input)) throw new RecoveryError('invalid_state');
    ancestors.add(input);
    const keys = Reflect.ownKeys(input);
    const output: unknown[] | Record<string, unknown> = Array.isArray(input) ? [] : {};
    if (Array.isArray(input) && keys.length !== input.length + 1) throw new RecoveryError('invalid_state');
    for (const key of keys) {
      if (Array.isArray(input) && key === 'length') continue;
      if (typeof key !== 'string' || Buffer.byteLength(key, 'utf8') > maxBytes || (rejectDataUrls && containsRecoveryDataUrl(key))) {
        throw new RecoveryError('invalid_state');
      }
      const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
      if (!descriptor.enumerable || !('value' in descriptor)) throw new RecoveryError('invalid_state');
      if (Array.isArray(input) && !/^(0|[1-9]\d*)$/.test(key)) throw new RecoveryError('invalid_state');
      Object.defineProperty(output, key, {
        value: visit(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true,
      });
    }
    ancestors.delete(input);
    return output;
  }
  try {
    const cloned = visit(value, 0);
    if (Buffer.byteLength(JSON.stringify(cloned), 'utf8') > maxBytes) throw new RecoveryError('invalid_state');
    return cloned as T;
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    throw new RecoveryError('invalid_state');
  }
}

export function canonicalRecoveryJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalRecoveryJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalRecoveryJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function onlyKeys(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new RecoveryError('invalid_state');
}

export function isRecoveryStepId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[^!-~]/.test(value);
}

export function assertRecoveryScope(scope: AssistantRecoveryScope): void {
  if (!isRecord(scope) || (['instanceId', 'siteId', 'userId', 'userMessageLogId'] as const).some(key =>
    typeof scope[key] !== 'string' || !scope[key].trim() || scope[key].length > 200)) {
    throw new RecoveryError('missing');
  }
  if (scope.generation !== undefined && (!Number.isSafeInteger(scope.generation) || scope.generation < 0)) {
    throw new RecoveryError('invalid_state');
  }
  if (scope.turnId !== undefined && (typeof scope.turnId !== 'string' || !UUID.test(scope.turnId))) {
    throw new RecoveryError('invalid_state');
  }
}

export function parseRecoveryExecution(value: unknown): AssistantRecoveryExecution {
  if (!isRecord(value)) throw new RecoveryError('invalid_state');
  const stringKeys = ['systemPrompt', 'agentType', 'userPhone', 'instanceNodeId', 'contextString'];
  const optionalKeys = [...stringKeys, 'expectedResultsAmount', 'toolOverrides', 'selectedSkills', 'approvedImport', 'executionMode', 'resumePlanId', 'executionRouting', 'modelProfile', 'callerSource', 'connectorIdHint', 'leadBulkUserSession', 'catalogUserSession', 'reasoningEffort', 'askReview'];
  onlyKeys(value, ['customTools', 'useSdkTools', ...optionalKeys]);
  // Absent optional arguments are common at the workflow boundary. Only this top-level
  // omission is permitted; nested undefined values could erase a tool receipt.
  const present: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') throw new RecoveryError('invalid_state');
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!descriptor.enumerable || !('value' in descriptor)) throw new RecoveryError('invalid_state');
    if (descriptor.value === undefined && optionalKeys.includes(key)) continue;
    present[key] = descriptor.value;
  }
  const result = cloneRecoveryJson(present, MAX_RECOVERY_EXECUTION_BYTES);
  if ('modelProfile' in result && result.modelProfile !== 'instance-assistant') throw new RecoveryError('invalid_state');
  if (('reasoningEffort' in result || 'askReview' in result) && (result.executionMode !== 'direct' ||
      result.instanceNodeId || result.agentType || (result.expectedResultsAmount ?? 1) !== 1 ||
      ('reasoningEffort' in result && !isAskLevel(result.reasoningEffort)) ||
      ('askReview' in result && result.askReview !== 'v1' && result.askReview !== 'v2'))) throw new RecoveryError('invalid_state');
  if ('connectorIdHint' in result && (result.callerSource !== 'interactive' || typeof result.connectorIdHint !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(result.connectorIdHint))) throw new RecoveryError('invalid_state');
  if ('callerSource' in result && result.callerSource !== 'interactive' && result.callerSource !== 'background') {
    throw new RecoveryError('invalid_state');
  }
  if ('leadBulkUserSession' in result && (result.leadBulkUserSession !== true || result.callerSource !== 'interactive' || result.instanceNodeId ||
    (result.expectedResultsAmount ?? 1) !== 1)) throw new RecoveryError('invalid_state');
  if ('catalogUserSession' in result && (result.catalogUserSession !== true || result.callerSource !== 'interactive' || result.instanceNodeId ||
    (result.expectedResultsAmount ?? 1) !== 1)) throw new RecoveryError('invalid_state');
  if ('resumePlanId' in result && (typeof result.resumePlanId !== 'string' || !UUID.test(result.resumePlanId) ||
    result.executionMode !== 'harness' || result.callerSource !== 'interactive' || result.instanceNodeId || result.catalogUserSession ||
    result.connectorIdHint || (result.expectedResultsAmount ?? 1) !== 1)) throw new RecoveryError('invalid_state');
  if ('executionRouting' in result) {
    const ref = result.executionRouting;
    if (!isRecord(ref) || typeof ref.siteId !== 'string' || !ref.siteId.trim()) throw new RecoveryError('invalid_state');
    onlyKeys(ref, ref.payer === 'platform' ? ['payer', 'siteId']
      : ['payer', 'siteId', 'connectionId', 'policyVersion', 'credentialVersion']);
    if (ref.payer !== 'platform' && (ref.payer !== 'customer' || typeof ref.connectionId !== 'string' || !ref.connectionId.trim()
      || !Number.isSafeInteger(ref.policyVersion) || (ref.policyVersion as number) < 1
      || !Number.isSafeInteger(ref.credentialVersion) || (ref.credentialVersion as number) < 1)) throw new RecoveryError('invalid_state');
  }
  if (!Array.isArray(result.customTools) || typeof result.useSdkTools !== 'boolean' ||
      ('executionMode' in result && !isAssistantExecutionMode(result.executionMode)) ||
      stringKeys.some(key => key in result && typeof result[key] !== 'string') ||
      ('instanceNodeId' in result && !(result.instanceNodeId as string).trim()) ||
      ('toolOverrides' in result && !isRecord(result.toolOverrides)) ||
      ('expectedResultsAmount' in result && (!Number.isSafeInteger(result.expectedResultsAmount) ||
        (result.expectedResultsAmount as number) < 1))) {
    throw new RecoveryError('invalid_state');
  }
  return result as AssistantRecoveryExecution;
}

export function parseRecoveryCheckpoint(value: unknown, rejectDataUrls = true): Pick<AssistantRecoverySnapshot, 'messages' | 'continuation'> {
  const result = cloneRecoveryJson(value, MAX_RECOVERY_MESSAGES_BYTES + 64 * 1024, rejectDataUrls);
  if (!isRecord(result) || !Array.isArray(result.messages)) throw new RecoveryError('invalid_state');
  onlyKeys(result, ['messages', 'continuation']);
  cloneRecoveryJson(result.messages, MAX_RECOVERY_MESSAGES_BYTES, rejectDataUrls);
  if ('continuation' in result) {
    const continuation = result.continuation;
    if (!isRecord(continuation)) throw new RecoveryError('invalid_state');
    onlyKeys(continuation, ['responseNodeIds']);
    const ids = continuation.responseNodeIds;
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !id.trim() || id.length > 200) ||
        new Set(ids).size !== ids.length) throw new RecoveryError('invalid_state');
  }
  return result as Pick<AssistantRecoverySnapshot, 'messages' | 'continuation'>;
}

export function parseRecoverySnapshot(value: unknown): AssistantRecoverySnapshot {
  const result = cloneRecoveryJson(value, MAX_RECOVERY_SNAPSHOT_BYTES);
  if (!isRecord(result)) throw new RecoveryError('invalid_state');
  onlyKeys(result, ['version', 'revision', 'execution', 'nodeFingerprint', 'messages', 'continuation', 'inFlight', 'respawnCount', 'lease_token',
    'inFlightSince', 'inFlightKind', 'turnId', 'turnDispatched', 'waitingPlanId', 'lastActivityAt', 'retryNotBefore', 'toolObservations', 'interruptionContext', 'conversationOnly',
    'stepRetry', 'restrictedTurnEvidence', 'uncertainToolEffect', 'settledRecovery', 'settledTurnPending', 'searches', 'history', 'requestHandoff','review','objective','askDelivery','askReviewPending']);
  if (result.version !== 1 || typeof result.revision !== 'string' || !UUID.test(result.revision) || typeof result.inFlight !== 'boolean' ||
      !Number.isSafeInteger(result.respawnCount) || (result.respawnCount as number) < 0 ||
      ('lease_token' in result && (typeof result.lease_token !== 'string' || !UUID.test(result.lease_token)))) {
    throw new RecoveryError('invalid_state');
  }
  for (const key of ['inFlightSince', 'lastActivityAt', 'retryNotBefore']) {
    if (key in result && (typeof result[key] !== 'string' || !Number.isFinite(Date.parse(result[key] as string)))) {
      throw new RecoveryError('invalid_state');
    }
  }
  if ('waitingPlanId' in result && (typeof result.waitingPlanId !== 'string' || !UUID.test(result.waitingPlanId) ||
      result.inFlightKind !== 'plan' || !isRecord(result.execution) || result.execution.executionMode !== 'harness')) throw new RecoveryError('invalid_state');
  if ('inFlightKind' in result && result.inFlightKind !== 'turn' && result.inFlightKind !== 'plan') {
    throw new RecoveryError('invalid_state');
  }
  if ('turnId' in result && (!result.inFlight || result.inFlightKind !== 'turn' ||
      typeof result.turnId !== 'string' || !UUID.test(result.turnId))) throw new RecoveryError('invalid_state');
  if ('turnDispatched' in result && (result.turnDispatched !== true || !result.turnId)) throw new RecoveryError('invalid_state');
  if ('settledRecovery' in result && result.settledRecovery !== 'context' && result.settledRecovery !== 'evidence_only') {
    throw new RecoveryError('invalid_state');
  }
  if ('settledTurnPending' in result && (result.settledTurnPending !== true || !result.settledRecovery || result.inFlight)) {
    throw new RecoveryError('invalid_state');
  }
  if ('restrictedTurnEvidence' in result && result.restrictedTurnEvidence !== true) throw new RecoveryError('invalid_state');
  if ('uncertainToolEffect' in result && result.uncertainToolEffect !== true) throw new RecoveryError('invalid_state');
  if ('searches' in result && (!isRecord(result.searches) || Object.entries(result.searches).some(([digest, state]) =>
      !/^[a-f0-9]{64}$/.test(digest) || (state !== 'started' && state !== 'confirmed')))) throw new RecoveryError('invalid_state');
  if ('history' in result) {
    const head = result.history;
    if (!isRecord(head) || typeof head.digest !== 'string' || !/^[a-f0-9]{64}$/.test(head.digest) ||
        !Number.isSafeInteger(head.through) || (head.through as number) < 1) throw new RecoveryError('invalid_state');
    onlyKeys(head, ['digest', 'through']);
  }
  if ('stepRetry' in result) {
    const retry = result.stepRetry;
    if (!isRecord(retry) || !isRecoveryStepId(retry.stepId) || !result.inFlight || result.inFlightKind !== 'turn' ||
        (retry.state !== 'permitted' && retry.state !== 'consumed') ||
        (retry.state === 'permitted' && !result.retryNotBefore)) throw new RecoveryError('invalid_state');
    onlyKeys(retry, ['stepId', 'state', 'provider']);
    if ('provider' in retry) {
      const window = retry.provider;
      if (!isRecord(window) || typeof window.startedAt !== 'number' || !Number.isSafeInteger(window.startedAt) ||
          window.startedAt < 0 || typeof window.attempt !== 'number' || !Number.isSafeInteger(window.attempt) ||
          window.attempt < 1 || window.attempt > PROVIDER_RETRY_OFFSETS_MS.length ||
          ('explanationOnly' in window && window.explanationOnly !== true)) throw new RecoveryError('invalid_state');
      onlyKeys(window, ['startedAt', 'attempt', 'explanationOnly']);
    }
  }
  if ('conversationOnly' in result && (result.conversationOnly !== true ||
      result.inFlightKind === 'plan' || (isRecord(result.execution) && result.execution.instanceNodeId))) {
    throw new RecoveryError('invalid_state');
  }
  if ('interruptionContext' in result && (typeof result.interruptionContext !== 'string' ||
      Buffer.byteLength(result.interruptionContext, 'utf8') > 24 * 1024 || containsRecoveryDataUrl(result.interruptionContext))) {
    throw new RecoveryError('invalid_state');
  }
  if ('toolObservations' in result) {
    if (!Array.isArray(result.toolObservations) || result.toolObservations.length > 8) throw new RecoveryError('invalid_state');
    for (const observation of result.toolObservations) {
      if (!isRecord(observation)) throw new RecoveryError('invalid_state');
      onlyKeys(observation, ['name', 'args', 'outcome', 'reportedUnknownEffect', 'result', 'observedAt']);
      if (typeof observation.name !== 'string' || Buffer.byteLength(observation.name) > 128 ||
          typeof observation.args !== 'string' || Buffer.byteLength(observation.args) > 1024 ||
          !['unknown', 'returned', 'threw'].includes(observation.outcome as string) ||
          ('reportedUnknownEffect' in observation && (typeof observation.reportedUnknownEffect !== 'boolean' || observation.outcome !== 'returned')) ||
          typeof observation.observedAt !== 'string' || !Number.isFinite(Date.parse(observation.observedAt)) ||
          ('result' in observation && (typeof observation.result !== 'string' || Buffer.byteLength(observation.result) > 1024))) {
        throw new RecoveryError('invalid_state');
      }
    }
  }
  const execution = parseRecoveryExecution(result.execution);
  if ('askReviewPending' in result && (!execution.askReview || result.askReviewPending!==true || !Array.isArray(result.messages) ||
      result.messages.at(-1)?.name!=='ask_review_pending_v1')) throw new RecoveryError('invalid_state');
  if ('objective' in result && (execution.askReview !== 'v2' || !objectiveCheckpoint.safeParse(result.objective).success)) {
    throw new RecoveryError('invalid_state');
  }
  if ('askDelivery' in result && (!execution.askReview || typeof result.askDelivery !== 'string' || !UUID.test(result.askDelivery))) {
    throw new RecoveryError('invalid_state');
  }
  if ('review' in result) {
    const review = result.review;
    if (!execution.askReview || !isRecord(review) || typeof review.key !== 'string' || !/^[a-f0-9]{64}$/.test(review.key) ||
        ('eventId' in review && (typeof review.eventId !== 'string' || !UUID.test(review.eventId))) ||
        !['running','continue','accepted','limited'].some(state=>state===review.status)) throw new RecoveryError('invalid_state');
    onlyKeys(review,review.status === 'continue' ? ['key','status','eventId','feedback'] : ['key','status','eventId']);
    if (review.status === 'continue' && (typeof review.feedback !== 'string' || !review.feedback || review.feedback.length>8192)) throw new RecoveryError('invalid_state');
  }
  if ('requestHandoff' in result && (result.requestHandoff !== true || result.inFlight || result.lease_token ||
      result.respawnCount !== 0 || result.stepRetry || result.settledRecovery || result.retryNotBefore ||
      result.restrictedTurnEvidence || result.uncertainToolEffect || execution.callerSource !== 'interactive' ||
      execution.executionMode !== 'direct' || !execution.catalogUserSession || execution.instanceNodeId ||
      execution.connectorIdHint || execution.customTools.length || execution.approvedImport || execution.agentType ||
      execution.useSdkTools || execution.toolOverrides || !execution.executionRouting)) throw new RecoveryError('invalid_state');
  if (execution.instanceNodeId
    ? typeof result.nodeFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(result.nodeFingerprint)
    : 'nodeFingerprint' in result) throw new RecoveryError('invalid_state');
  parseRecoveryCheckpoint({ messages: result.messages, ...('continuation' in result ? { continuation: result.continuation } : {}) });
  const snapshot = { ...result, execution } as AssistantRecoverySnapshot;
  // Normalize the detached copy, never rewrite an old action outside its owned
  // revision CAS. Older writers stored only the returned observation or a full
  // tool message and could clear the ring at the next completed checkpoint.
  if (snapshot.uncertainToolEffect || snapshot.toolObservations?.some(observationHasUnknownToolEffect) ||
      checkpointHasUnknownToolEffect(snapshot.messages) || interruptedContextHasUnknownToolEffect(snapshot.interruptionContext)) {
    snapshot.uncertainToolEffect = true;
    snapshot.restrictedTurnEvidence = true;
  }
  return snapshot;
}