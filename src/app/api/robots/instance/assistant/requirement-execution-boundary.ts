import { createHash, randomUUID } from 'node:crypto';
import { isBusinessTool } from '@/lib/tools/business-policy';
import { z } from 'zod';
import { AssistantExecutionBoundaryError, type AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { persistResult, RECEIPT_MAX_BYTES, RESULT_MAX_BYTES, serializedBytes, SNAPSHOT_MAX_BYTES } from '@/lib/harness/engine-results';
import { operationFingerprint, redactData, safeError } from '@/lib/harness/security';
import { sameJson } from '@/lib/harness/store';
import type { RequirementRun } from '@/lib/harness/requirement-types';
import type { ArtifactStore, HarnessSession, HarnessTool, Message, SessionStore, ToolCall, ToolContext, ToolResult } from '@/lib/harness/types';
import { isCompletedLocalCommand, isRequirementDiagnosticRead, requirementOperationFingerprint, requirementOperationResult } from './requirement-operation';
import { HISTORY_RECEIPT_BUDGET, historySchema, artifactSchema } from './requirement-history';
import { readSegment } from './requirement-archive';
import { compactRequirement, historyLength, historyStart, providerMessages, readSessionPage, type Summarize } from './requirement-memory';
import { withRequirementChargeContext } from '@/lib/services/billing/requirement-charge-context';
import { withSearchCharge } from '@/lib/services/billing/search-charge-context';
import { toolCallKey } from '@/lib/services/tool-invocation';
import { requirementRecoveryPolicy } from './requirement-recovery-policy';
import { recordEvidence, verifyRecordUpdates } from './requirement-record-evidence';
import { activityKind, recordProtocolResult, rememberSearch, searchKey } from './requirement-activity';

type LogEvent = { key: string; log_type: string; message: string; tool_name?: string; tool_call_id?: string;
  tool_args?: any; tool_result?: any; is_error?: boolean; details?: Record<string, unknown> };
type Input = { session: HarnessSession; store: SessionStore; owner: string; run: RequirementRun;
  artifacts: ArtifactStore; redact: (s: string) => string; assertActive: () => Promise<void>;
  signal: AbortSignal; tools: HarnessTool[]; writeLog: (event: LogEvent) => Promise<void>;
  readLegacyFinishGeneration?: (key: string, callId: string) => Promise<number>;
  onCheckpoint?: (context: { owner: string; assertActive: () => Promise<void>; signal: AbortSignal }) => Promise<void> };
// Optional JSON snapshot extension: old snapshots need no schema migration.
type AssistantSession = HarnessSession & { assistantAuditCursor?: number; assistantExecutionVersion?: 0 | 1 };

const callSchema = z.object({ id: z.string().min(1).max(200), name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  arguments: z.string().max(100000) });
const replayObservation = () => ({ ok: false, executed: false, error: { code: 'TOOL_CALL_ALREADY_EXECUTED',
  effectStarted: false, message: 'This call ID was already recorded. No new execution. Check the original receipt for its outcome.' } });
const finishSchema = z.object({
  summary: z.string().max(24000).refine(text => text.trim().length > 0, 'A final answer is required.'),
  outcome: z.enum(['implemented', 'partial', 'unable']),
  disposition: z.enum(['continue', 'final']).optional(),
}).strict();

/** Durability adapter only. The canonical assistant owns inference, routing and execution wrappers. */
export function createRequirementExecutionBoundary(input: Input): {
  boundary: AssistantExecutionBoundary; getSession: () => HarnessSession; getMessages: () => any[];
  initialize: () => Promise<void>; finish: () => Promise<void>; controlTools: any[];
  compact: (objective: string, summarize: Summarize) => Promise<boolean>;
  executeHarnessTool: (name: string, args: any) => Promise<ToolResult>;
} {
  let session: AssistantSession = structuredClone(input.session);
  let confirmedSession = structuredClone(session);
  let measuredAt = Date.now();
  let initialized = false;
  let poisoned = false;
  // Sanitized first boundary outcome, never arbitrary adapter error payloads.
  let firstBoundaryFailure: Error | undefined;
  let awaitingModel = false;
  let contextBytes: { instructions: number; tools: number; messages: number } | undefined;
  let executing: { call: ToolCall; args: Record<string, unknown>; adapterUsed: boolean } | undefined;
  let acceptedFinish: { id: string; answer: z.infer<typeof finishSchema> } | undefined;
  const generation = input.run.executionGeneration;
  let checkpointAttempted = false;
  const tools = new Map(input.tools.map(tool => [tool.name, tool]));
  // Retired name stays reserved only to absorb historical calls without dispatch.
  const controlNames = new Set(['finish_task', 'read_session_history', 'read_result_artifact', 'reconcile_operation', verifyRecordUpdates.name]);
  const fatal = (): never => { throw new AssistantExecutionBoundaryError(); };
  // Once a persistence/ownership boundary fails, this instance cannot dispatch again.
  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (poisoned) {
      throw firstBoundaryFailure;
    }
    try {
      const result = await fn();
      // Adapters may turn a nested guard exception into tool-result data.
      // That must not authorize further persistence or hide the original failure.
      if (poisoned) throw firstBoundaryFailure;
      return result;
    } catch (error) {
      if (poisoned) throw firstBoundaryFailure;
      // An idle transport deadline is a slice boundary, not an uncertain effect.
      // Preserve only the actual host timeout. Storage/ownership and inference
      // failures stay fatal; canonical tool interruptions recover without replay.
      const hostTimeout = input.signal.aborted && error === input.signal.reason &&
        error instanceof DOMException && error.name === 'TimeoutError';
      const confirmed = sameJson(session.messages, confirmedSession.messages) &&
        sameJson(session.uncertainOperations, confirmedSession.uncertainOperations) &&
        sameJson(session.reconciledOperations, confirmedSession.reconciledOperations);
      const idleTimeout = hostTimeout &&
        !awaitingModel && !executing && !session.pending && !outstanding().length &&
        !confirmedSession.pending && confirmed;
      // Only the exact transport timeout with a durable canonical batch may yield.
      // Next initialization closes interrupted calls without replay. In-flight
      // inference/billing and unconfirmed persistence remain fail-closed.
      const interruptedBatch = hostTimeout && !awaitingModel && confirmed &&
        confirmedSession.assistantExecutionVersion === 1 &&
        sameJson(session.pending, confirmedSession.pending) && outstanding().length > 0;
      poisoned = true;
      session = structuredClone(confirmedSession);
      firstBoundaryFailure = idleTimeout ? error as DOMException
        : interruptedBatch ? new AssistantExecutionBoundaryError('canonical_slice_interrupted')
        : error instanceof AssistantExecutionBoundaryError ? error : new AssistantExecutionBoundaryError();
      throw firstBoundaryFailure;
    }
  };
  const active = async () => {
    if (poisoned) throw firstBoundaryFailure;
    input.signal.throwIfAborted();
    try { await input.assertActive(); } catch (error) {
      if (error === input.signal.reason) throw error;
      if (error instanceof AssistantExecutionBoundaryError && error.code === 'instance_access_denied') throw error;
      throw new AssistantExecutionBoundaryError('execution_check_failed');
    }
    try { await input.store.assertOwner(session.id, input.run.siteId, input.owner, 180); }
    catch { throw new AssistantExecutionBoundaryError('session_lease_failed'); }
  };
  const key = (phase: string, index: number, id = '') => `requirement-assistant:${createHash('sha256')
    .update(JSON.stringify([session.id, phase, index, id])).digest('hex')}`;
  const log = async (event: LogEvent) => { await active(); await input.writeLog(redactData(event, input.redact)); };
  const save = async () => {
    await active();
    const now = Date.now();
    const next = redactData({ ...session, activeMs: session.activeMs + Math.max(0, now - measuredAt),
      updatedAt: new Date(now).toISOString() }, input.redact);
    if (serializedBytes(next) > SNAPSHOT_MAX_BYTES) return fatal();
    try { session = structuredClone(await input.store.save(next, input.run.siteId, input.owner)); }
    catch { throw new AssistantExecutionBoundaryError('session_save_failed'); }
    confirmedSession = structuredClone(session);
    measuredAt = now;
  };
  const outstanding = () => {
    const receipts = new Set(session.messages.filter(message => message.role === 'tool').map(message => message.toolCallId));
    return session.messages.flatMap(message => message.toolCalls || []).filter(call => !receipts.has(call.id));
  };
  const pause = async (reason: string): Promise<never> => {
    session.status = 'paused'; session.reason = reason; await save(); return fatal();
  };
  const ready = async () => {
    if (!initialized || session.status !== 'running') return fatal();
    await active();
  };
  const effectArgs = (args: any) => {
    const { thought_process: _thoughtProcess, ...rest } = z.record(z.unknown()).parse(args);
    return rest;
  };
  const argsFor = (call: ToolCall) => {
    const raw = effectArgs(JSON.parse(call.arguments));
    const args = tools.get(call.name)?.normalizeArguments?.(raw) ?? raw;
    if (!sameJson(args, redactData(args, input.redact))) return fatal();
    return args;
  };
  // Never append a second receipt under an existing ID: outstanding(), artifacts
  // and completion recovery all rely on a one-to-one call/receipt relationship.
  const admitCalls = async (calls: ToolCall[]) => {
    const batch = new Set<string>();
    for (const call of calls) {
      if (batch.has(call.id) || !sameJson(call, redactData(call, input.redact))) return fatal();
      batch.add(call.id);
      argsFor(call);
    }
    if (!calls.length) return;
    const prior = new Map<string, ToolCall>();
    const collect = (rows: Message[]) => {
      for (const row of rows) for (const original of row.toolCalls ?? []) {
        if (batch.has(original.id)) prior.set(original.id, original);
      }
    };
    collect(session.messages);
    // Archived IDs alone cannot prove that the tool and arguments match.
    const memory = session.requirementMemory;
    if (memory) {
      const archived = memory.callIds.filter(id => batch.has(id));
      for (const segment of memory.segments) {
        if (archived.every(id => prior.has(id))) break;
        await active();
        collect(await readSegment(input, session.id, segment));
      }
      if (archived.some(id => !prior.has(id))) return fatal();
    }
    for (const call of calls) {
      const original = prior.get(call.id);
      if (!original) continue;
      if (original.name !== call.name || !sameJson(JSON.parse(original.arguments), JSON.parse(call.arguments))) return fatal();
      call.replayOf = call.id;
      call.id = `replay_${randomUUID()}`;
    }
  };
  const context = (operationId: string): ToolContext => ({ sessionId: session.id, operationId,
    signal: input.signal, assertActive: () => guard(active) });
  const checkpoint = async () => {
    if (!input.onCheckpoint || checkpointAttempted || session.pending || outstanding().length) return;
    checkpointAttempted = true;
    await active();
    // Infrastructure backup is best effort, but ownership loss remains fatal.
    try { await input.onCheckpoint({ owner: input.owner, assertActive: () => guard(active), signal: input.signal }); }
    catch (error) {
      // Preserve the original failure through nested guards; the outer guard
      // alone decides whether the host timeout is a safe idle slice boundary.
      if (poisoned || error === input.signal.reason) throw error;
      if (error instanceof Error && /(?:Recovery|Ownership|SessionStore|ArtifactStore|HostStateStore|Database|Billing)Error$/.test(error.name)) return fatal();
    }
    await active();
  };

  const completeFinish = async (id: string, answer: z.infer<typeof finishSchema>) => {
    await checkpoint();
    await active();
    // The finish receipt is already durable. Retry only delivery with the same
    // session/call key, never inference or the operations reported by the model.
    try {
      await input.writeLog({ key: `finish-answer:${id}`, log_type: 'agent_action', message: input.redact(answer.summary),
        details: { response_type: 'assistant_response', source: 'finish_task', outcome: answer.outcome } });
    } catch { throw new AssistantExecutionBoundaryError('canonical_audit_unavailable'); }
    session.status = 'completed'; session.reason = answer.outcome;
    await save();
    acceptedFinish = undefined;
  };

  const recoverCanonicalCalls = async () => {
    const pending = session.pending;
    const calls = outstanding();
    // A pending checkpoint without its original batch is corrupt, not permission
    // to invent a batch or dispatch an operation.
    if (pending && !session.messages.some(message => message.toolCalls?.some(call => sameJson(call, pending.call)))) return fatal();
    if (pending?.effect === 'write') {
      const pendingArgs = argsFor(pending.call);
      const identities = searchKey(pending.call.name, pendingArgs) ? [toolCallKey(pending.call.id)]
        : [pending.fingerprint, requirementOperationFingerprint(pending.call.name, pendingArgs)];
      for (const identity of identities) {
        if (identity && !session.uncertainOperations.includes(identity)) session.uncertainOperations.push(identity);
      }
      await save(); // Fence survives even if artifact/log/receipt persistence fails.
    }
    for (const call of calls) {
      await active();
      const wasPending = pending?.call.id === call.id;
      if (call.replayOf && wasPending) return fatal();
      const result: ToolResult = call.replayOf ? replayObservation() : { ok: false, error: wasPending
        ? { code: 'OPERATION_OUTCOME_UNKNOWN', message: 'Execution was interrupted after its dispatch checkpoint. Outcome is unknown; no operation was replayed.',
          ...(pending.effect === 'write' ? { ambiguous: true } : {}) }
        : { code: 'OPERATION_NOT_EXECUTED', message: 'This call was interrupted before its dispatch checkpoint and was not executed. Choose a fresh call if still needed.', effectStarted: false } };
      if (serializedBytes(session) + RECEIPT_MAX_BYTES + 4000 > SNAPSHOT_MAX_BYTES) return pause('transcript_storage_budget_exhausted');
      // Recovery must remain possible even when artifact capacity is exhausted.
      // Its bounded receipt is stored atomically in the already-reserved snapshot space.
      const receipt: Message = { role: 'tool', toolCallId: call.id,
        content: JSON.stringify(redactData(result, input.redact)) };
      const index = historyStart(session) + session.messages.findIndex(message => message.toolCalls?.some(candidate => candidate.id === call.id));
      await log({ key: key('tool-recovery', index, call.id), log_type: 'tool_result',
        message: 'Interrupted canonical call resolved without replay.', tool_name: call.name, tool_call_id: call.id,
        tool_result: JSON.parse(receipt.content), is_error: true, details: { recovery: true, dispatched_checkpoint: wasPending } });
      session.messages.push(receipt);
      if (wasPending) delete session.pending;
      session.assistantAuditCursor = historyLength(session);
      await save();
    }
    // Defensive compatibility with an already-receipted pending call: no duplicate receipt.
    if (session.pending) { delete session.pending; await save(); }
  };

  const initialize = () => guard(async () => {
    if (initialized) return;
    await active();
    if (!Number.isSafeInteger(generation) || generation < 0 || session.id !== input.run.sessionId || session.request.requirementId !== input.run.requirementId ||
      tools.size !== input.tools.length || input.tools.some(tool => controlNames.has(tool.name))) return fatal();
    if (![session.turns, session.allocatedTokens, session.activeMs].every(value => Number.isSafeInteger(value) && value >= 0) ||
      !Object.values(session.request.limits).every(value => Number.isSafeInteger(value) && value > 0)) return fatal();
    // History is already durable and readable through read_session_history. Do not
    // copy it to the timeline or spend the slice deadline on historical log writes.
    const canonicalCheckpoint = session.assistantExecutionVersion === 1 ||
      (session.assistantExecutionVersion === undefined && Number.isSafeInteger(session.assistantAuditCursor) && session.assistantAuditCursor! >= 0 &&
        session.reason !== 'migration_pending_operation_requires_reconciliation');
    const cursor = Number.isSafeInteger(session.assistantAuditCursor) && session.assistantAuditCursor! >= 0
      ? Math.min(session.assistantAuditCursor!, historyLength(session)) : 0;
    const migrationPending = !canonicalCheckpoint && (!!session.pending || outstanding().length > 0);
    if (migrationPending) {
      // Unlike the old engine, NEVER replay even a read or an undispatched legacy call.
      session.assistantExecutionVersion = 0; // Import cursor is NOT a canonical dispatch marker.
      if (session.pending?.effect === 'write' && !session.uncertainOperations.includes(session.pending.fingerprint)) {
        session.uncertainOperations.push(session.pending.fingerprint);
      }
      await log({ key: key('migration-pending', historyLength(session), session.pending?.call.id), log_type: 'error',
        message: 'Imported unfinished operation requires trusted reconciliation. No operation was replayed.', is_error: true });
      session.status = 'paused'; session.reason = 'migration_pending_operation_requires_reconciliation';
    }
    session.assistantAuditCursor = historyLength(session);
    if (migrationPending || cursor < historyLength(session)) await save();
    initialized = true;
    // Upgrade old transport fingerprints without removing their original fences.
    let upgradedFence = false;
    for (const message of session.messages) for (const call of message.toolCalls || []) {
      if (!['tools', 'webSearch'].includes(call.name) || !session.uncertainOperations.length) continue;
      const args = argsFor(call);
      const oldIdentity = operationFingerprint(call.name, args);
      const identity = requirementOperationFingerprint(call.name, args);
      if (session.uncertainOperations.includes(oldIdentity) || session.uncertainOperations.includes(identity)) {
        const scoped = searchKey(call.name, args) ? toolCallKey(call.id) : identity;
        if (scoped && !session.uncertainOperations.includes(scoped)) { session.uncertainOperations.push(scoped); upgradedFence = true; }
      }
    }
    if (upgradedFence && session.status === 'running') await save();
    if (canonicalCheckpoint && session.status === 'running') {
      await recoverCanonicalCalls();
      // A cron retry keeps its generation; an authorized change advances it
      // without replacing the session. Never project a prior generation's answer.
      const last = session.messages.at(-1);
      const finishCall = last?.role === 'tool' && session.messages.flatMap(message => message.toolCalls || [])
        .find(call => call.id === last.toolCallId && call.name === 'finish_task');
      if (finishCall && !session.pending && !outstanding().length) {
        const receipt = JSON.parse(last!.content);
        if (receipt.ok === true) {
          const answer = effectArgs(JSON.parse(finishCall.arguments));
          // A wrapper's generic success is not an accepted finish_task result.
          if (!sameJson(receipt.output, answer)) return fatal();
          const finish = finishSchema.parse(answer);
          // Only the receipt, not an upgrade on another turn, selects recovery semantics.
          if (last!.finishProtocol !== undefined && (last!.finishProtocol !== 2 || finish.disposition !== undefined ||
              last!.requirementGeneration === undefined)) return fatal();
          const index = historyStart(session) + session.messages.findIndex(message => message.toolCalls?.some(call => call.id === finishCall.id));
          const origin = last!.requirementGeneration === undefined
            ? await input.readLegacyFinishGeneration?.(key('tool-result', index, finishCall.id), finishCall.id)
            : last!.requirementGeneration;
          if (origin === undefined || !Number.isSafeInteger(origin) || origin < 0 || origin > generation) return fatal();
          if (origin < generation) {
            delete session.reason;
            return;
          }
          // Old, already acknowledged receipts predate disposition. Preserve their
          // exact delivery contract on a same-generation crash, not a new decision.
          if (finish.disposition !== 'continue') await completeFinish(finishCall.id, finish);
        }
      }
    }
  });

  const executeHarnessTool = async (name: string, args: any): Promise<ToolResult> => {
    // Host wrappers call this ONLY inside the exact callback supplied to executeTool.
    // No ambient/reconstructed operation ID, and no second dispatch in one callback.
    if (!executing || executing.call.name !== name || executing.adapterUsed ||
      !sameJson(effectArgs(args), effectArgs(JSON.parse(executing.call.arguments)))) return fatal();
    executing.adapterUsed = true;
    await guard(active);
    const adapter = tools.get(name);
    if (!adapter) return fatal();
    return adapter.execute(executing.args, context(executing.call.id));
  };

  const executeControl = async (name: string, args: any): Promise<ToolResult> => {
    if (!executing || executing.call.name !== name || executing.adapterUsed ||
      !sameJson(effectArgs(args), effectArgs(JSON.parse(executing.call.arguments)))) return fatal();
    executing.adapterUsed = true;
    await guard(active);
    args = effectArgs(args);
    if (name === 'finish_task') {
      const finish = finishSchema.parse(args);
      const batch = session.messages.findLast(row => row.toolCalls?.some(call => call.id === executing!.call.id));
      if (outstanding().length !== 1 || batch?.toolCalls?.length !== 1) {
        return { ok: false, error: { code: 'OUTSTANDING_OPERATIONS', message: 'Finish only after outstanding operations are resolved.' } };
      }
      if (finish.disposition !== undefined) {
        return { ok: false, error: { code: 'INVALID_DISPOSITION', effectStarted: false,
          message: 'No final answer sent. Omit disposition. Keep working directly with tools; use finish_task alone only for a final delivery.' } };
      }
      acceptedFinish = { id: executing.call.id, answer: finish };
      return { ok: true, output: finish };
    }
    if (name === verifyRecordUpdates.name) {
      const { assertToolScreenAccess } = await import('@/app/api/agents/tools/router/screen-access');
      await assertToolScreenAccess('record', { siteId: input.run.siteId, userId: input.run.userId });
      return recordEvidence(session, input, args, () => guard(active), async category_id => {
        const { getRecordsCore } = await import('@/app/api/agents/tools/record/get/core');
        await assertToolScreenAccess('record', { siteId: input.run.siteId, userId: input.run.userId });
        await guard(active);
        const result = await getRecordsCore(input.run.siteId, { action: 'list', category_id, limit: 100 });
        return result.success ? result.data : null;
      });
    }
    if (name === 'read_session_history') {
      const page = historySchema.parse(args);
      const id = executing.call.id;
      return guard(() => readSessionPage(session, input, page, id));
    }
    if (name === 'read_result_artifact') {
      const page = artifactSchema.parse(args);
      const result = await guard(() => input.artifacts.read(session.id, input.run.siteId, input.owner, page.id, page.offset, page.limit));
      return result ? { ok: true, output: result } : { ok: false, error: { code: 'ARTIFACT_NOT_FOUND', message: 'No artifact in this session.' } };
    }
    return { ok: false, error: { code: 'TOOL_RETIRED', effectStarted: false,
      message: 'Use ordinary history and state inspection tools. Recovery is governed by the host operation policy, not a reconciliation command.' } };
  };

  const controlTools = [
    verifyRecordUpdates,
    { name: 'finish_task', description: 'Terminal delivery only. Call alone after operations settle. implemented = scope satisfied with evidence; partial = useful but incomplete final delivery; unable = no useful delivery possible. Do not end while viable work remains.',
      parameters: { type: 'object', properties: { summary: { type: 'string', minLength: 1, maxLength: 24000, description: 'Final answer in the user’s language: confirmed results and evidence, gaps, limitations, why work must end and any indispensable input.' },
        outcome: { type: 'string', enum: ['implemented', 'partial', 'unable'] } },
        required: ['summary', 'outcome'], additionalProperties: false } },
    { name: 'read_session_history', description: 'Read bounded durable history by zero-based message offset. No raw reasoning; tool calls show identity only. History results are messages-index references, never expanded. Oversized content is an excerpt: nextOffset advances messages; to continue content use the same index as offset, limit 1 and nextContentOffset as contentOffset (UTF-16 units of redacted content). Artifact references still use read_result_artifact.',
      parameters: { type: 'object', properties: { offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 10 },
        contentOffset: { type: 'integer', minimum: 0, description: 'Read one message content page; limit must be 1 if supplied. Not available for history-result references.' } }, required: ['offset'], additionalProperties: false } },
    { name: 'read_result_artifact', description: 'Read complete redacted results using artifact ID and character offsets.',
      parameters: { type: 'object', properties: { id: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 8000 } }, required: ['id'], additionalProperties: false } },
  ].map(tool => ({ ...tool, execute: (args: any) => executeControl(tool.name, args) }));

  const boundary: AssistantExecutionBoundary & { redact: (text: string) => string } = {
    requirementRun: { session_id: session.id, run_id: input.run.runId,
      requirement_id: input.run.requirementId, execution_generation: generation },
    signal: input.signal,
    redact: input.redact,
    beforeModel: request => guard(async () => {
      await ready();
      if (executing || session.pending || outstanding().length || acceptedFinish) return fatal();
      if (serializedBytes(session) > 2400000) return pause('transcript_storage_budget_exhausted');
      if (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1) return fatal();
      // Historical counters are telemetry, not a second consumption budget.
      // The shared executor reserves account credits before provider dispatch.
      const allocation = Buffer.byteLength(JSON.stringify(request)) + request.maxOutputTokens;
      if (!Number.isSafeInteger(session.turns + 1) || !Number.isSafeInteger(allocation + session.allocatedTokens)) return fatal();
      session.assistantExecutionVersion = 1;
      contextBytes = { instructions: Buffer.byteLength(request.system), tools: serializedBytes(request.tools),
        messages: serializedBytes(request.messages) };
      session.turns++; session.allocatedTokens += allocation;
      await save();
      await active();
      awaitingModel = true;
    }),
    onModelMessage: raw => guard(async () => {
      await ready();
      if (!awaitingModel || outstanding().length || session.pending || raw?.role !== 'assistant' || serializedBytes(raw) > 200000) return fatal();
      const calls = z.array(callSchema).max(32).parse((raw.tool_calls || []).map((call: any) => ({
        id: call.id, name: call.function?.name, arguments: call.function?.arguments })));
      await admitCalls(calls);
      if (raw.reasoning_details && !sameJson(raw.reasoning_details, redactData(raw.reasoning_details, input.redact))) return fatal();
      const message: Message = { role: 'assistant', content: input.redact(typeof raw.content === 'string' ? raw.content : JSON.stringify(raw.content ?? '')),
        ...(calls.length ? { toolCalls: calls } : {}), ...(raw.reasoning_details ? { reasoningDetails: raw.reasoning_details } : {}) };
      session.messages.push(message);
      if (!calls.length) recordProtocolResult(session, generation, 'missing_action');
      else if (calls.some(call => call.name !== 'finish_task')) recordProtocolResult(session, generation);
      delete session.cloudFailure;
      await save();
      await log({ key: key('assistant', historyLength(session) - 1), log_type: 'agent_action', message: message.content.slice(0, 6000),
        details: { message_index: historyLength(session) - 1, tool_calls: calls.map(call => ({ id: call.id, name: call.name })),
          activity: activityKind(calls), estimated_context_bytes: contextBytes, turn: session.turns } });
      session.assistantAuditCursor = historyLength(session);
      await save();
      awaitingModel = false;
    }),
    executeTool: (incoming, execute) => guard(async () => {
      await ready();
      if (executing || session.pending) return fatal();
      const call = outstanding()[0];
      if (!call || incoming.id !== (call.replayOf ?? call.id) || incoming.name !== call.name || !sameJson(incoming.args, JSON.parse(call.arguments))) return fatal();
      if (call.replayOf) {
        // An observation never acquires a dispatch checkpoint or a billing permit.
        const result = replayObservation();
        const index = historyLength(session);
        await log({ key: key('tool-replay', index, call.id), log_type: 'tool_result',
          message: 'Repeated call ID; no dispatch.', tool_name: call.name, tool_call_id: call.id,
          tool_result: result, is_error: true, details: { replay_of: call.replayOf } });
        session.messages.push({ role: 'tool', toolCallId: call.id, content: JSON.stringify(result) });
        session.assistantAuditCursor = historyLength(session);
        await save();
        return result;
      }
      const args = argsFor(call);
      const query = searchKey(call.name, args);
      const search = query && toolCallKey(call.id);
      // Private business receipts stay in the actor's checkpoint. The shared
      // timeline is not an additional destination for arguments or results.
      const target = call.name === 'tools' && typeof args.name === 'string' ? args.name : call.name;
      const privateBatch = isBusinessTool(target);
      const previousSearch = search && session.searchReceipts?.generation === generation
        ? session.searchReceipts.entries.findLast(entry => entry.key === search) : undefined;
      const diagnosticRead = isRequirementDiagnosticRead(call.name, args);
      const policy = controlNames.has(call.name) ? 'read' : requirementRecoveryPolicy(call.name, args, tools);
      const effect: HarnessTool['effect'] = policy === 'read' ? 'read' : 'write';
      const fingerprint = search || requirementOperationFingerprint(call.name, args);
      const pending = { call, fingerprint, effect };
      const inlineControl = controlNames.has(call.name);
      // Controls have bounded output and use snapshot capacity, never the artifact
      // quota they are needed to inspect/recover. Reserve before invoking a control.
      const receiptBudget = !inlineControl ? RECEIPT_MAX_BYTES
        : call.name === 'read_session_history' ? HISTORY_RECEIPT_BUDGET
        : call.name === 'finish_task' ? 180000 : 100000;
      if (serializedBytes({ ...session, pending }) + receiptBudget + 4000 > SNAPSHOT_MAX_BYTES) return pause('transcript_storage_budget_exhausted');
      if (!inlineControl) await input.artifacts.reserve(session.id, input.run.siteId, input.owner, call.id, RESULT_MAX_BYTES);
      const index = historyStart(session) + session.messages.findIndex(message => message.toolCalls?.some(candidate => candidate.id === call.id));
      await log({ key: key('tool-start', index, call.id), log_type: 'tool_call', message: 'Tool execution checkpoint.',
        tool_name: call.name, tool_call_id: call.id, tool_args: privateBatch ? {private_arguments:true} : { preview: input.redact(call.arguments).slice(0, 6000) } });
      session.pending = pending;
      await save();
      await active();
      let output: any;
      if (call.name === 'reconcile_operation') {
        output = { ok: false, error: { code: 'TOOL_RETIRED', effectStarted: false,
          message: 'Reconciliation is retired. Inspect history/current state and continue under the operation recovery policy.' } };
      } else if (search && (previousSearch || session.uncertainOperations.includes(search))) {
        output = { ok:false, executed:false, error:{code:'TOOL_CALL_ALREADY_EXECUTED',effectStarted:false,
          message:previousSearch ? `This call already returned at receipt ${previousSearch.receiptIndex}.`
            : 'This call was already recorded. Its result is unknown.'} };
      } else if (!search && policy === 'verify_external' && session.uncertainOperations.includes(fingerprint)) {
        output = { ok: false, error: { code: 'OPERATION_RETRY_UNSAFE', effectStarted: false,
          message: 'This external or unclassified write has an unknown outcome and no safe retry contract. Inspect provider/process state, continue independent work, and report unresolved effects. Do not change arguments to bypass duplicate-effect protection.' } };
      } else {
        executing = { call, args, adapterUsed: false };
        try {
          // Preserve the exact callback and attribute in-process tool charges to
          // this host-owned requirement, never to model-selected metadata.
          let billingStop: AssistantExecutionBoundaryError | undefined;
          try {
            output = await withRequirementChargeContext({ ...input.run, operationId: call.id,
              onBillingStop: error => { billingStop ??= error; } }, query
                ? () => withSearchCharge({ ...input.run, generation }, query, execute, call.id) : execute);
          } finally {
            // Native web search pays before dispatch. Only a denial from this
            // host's debit hook proves that nothing ran. For arbitrary adapters
            // an earlier effect may already have happened, even on a denial.
            if (billingStop?.code === 'operation_budget_insufficient' && search && call.name === 'webSearch' && !tools.has(call.name)) {
              session.messages.push({ role: 'tool', toolCallId: call.id, requirementGeneration: generation,
                content: JSON.stringify({ ok: false, error: { code: 'OPERATION_NOT_EXECUTED', effectStarted: false,
                  message: 'Requirement budget refused this search before debit and dispatch.' } }) });
              delete session.pending;
              session.assistantAuditCursor = historyLength(session);
              session.status = 'paused';
              session.reason = 'assistant_execution_operation_budget_insufficient';
              await save();
              // The pause ends the running lease. Never renew it for a second
              // timeline write; the receipt and reason are already durable.
            }
            // A wrapper can swallow a debit exception. Never accept its reply.
            if (billingStop) throw billingStop;
          }
        } catch (error: any) {
          if (error instanceof AssistantExecutionBoundaryError) throw error;
          if (input.signal.aborted && error === input.signal.reason) throw error;
          if (input.signal.aborted || /(?:Recovery|Ownership|SessionStore|ArtifactStore|HostStateStore|Database|Billing)Error$/.test(error?.name || '')) return fatal();
          output = { ok: false, error: { code: 'TOOL_ERROR', message: safeError(error, input.redact),
            ...(effect === 'write' && error?.effectStarted !== false ? { ambiguous: true } : { effectStarted: false }) } };
        } finally { executing = undefined; }
      }
      await active();
      // Detach wrapper results before redaction; never mutate the canonical tool's object.
      const safeOutput = redactData(JSON.parse(JSON.stringify(output ?? null)), input.redact);
      const result = requirementOperationResult(safeOutput, diagnosticRead);
      if (call.name === 'finish_task' && result.ok &&
          (!acceptedFinish || acceptedFinish.id !== call.id || !sameJson(result.output, acceptedFinish.answer))) return fatal();
      const completedLocalCommand = tools.has(call.name) && isCompletedLocalCommand(call.name, safeOutput);
      if (!result.ok && effect === 'write' && result.error?.effectStarted !== false && !completedLocalCommand) {
        result.error = { code: result.error?.code || 'TOOL_ERROR', message: result.error?.message || 'Tool reported failure; inspect its effects under the recovery policy.', ...result.error, ambiguous: true };
      }
      if (effect === 'write' && result.error?.ambiguous && !session.uncertainOperations.includes(fingerprint)) session.uncertainOperations.push(fingerprint);
      const receipt: Message = inlineControl
        ? { role: 'tool', toolCallId: call.id, content: JSON.stringify(result),
          ...(call.name === 'finish_task' && result.ok ? { requirementGeneration: generation, finishProtocol: 2 as const } : {}) }
        : await persistResult({ artifacts: input.artifacts, sessionId: session.id, siteId: input.run.siteId,
          requirementGeneration: call.name === 'record' || (call.name === 'tools' && args.name === 'record') ? generation : undefined,
          owner: input.owner, call, result, redact: input.redact });
      if (search && !previousSearch) rememberSearch(session, generation, search, historyLength(session), result);
      if (call.name === 'finish_task' && !result.ok) recordProtocolResult(session, generation, 'invalid_delivery');
      if (serializedBytes(receipt) > receiptBudget) return fatal();
      await log({ key: key('tool-result', index, call.id), log_type: 'tool_result', message: 'Durable tool result recorded.',
        tool_name: call.name, tool_call_id: call.id, tool_result: privateBatch ? {success:result.ok} : JSON.parse(receipt.content), is_error: !result.ok });
      session.messages.push(receipt);
      delete session.pending;
      session.assistantAuditCursor = historyLength(session);
      if (call.name === 'finish_task' && !result.ok) acceptedFinish = undefined;
      await save();
      return diagnosticRead ? result : safeOutput;
    }),
    afterTurn: _messages => guard(async () => {
      if (!initialized || executing || session.pending || outstanding().length || awaitingModel) return fatal();
      if (session.status === 'completed' || session.status === 'paused') return;
      // Incremental assistant batches and bounded durable receipts are authoritative.
      // Do not replace them with provider context compaction or unbounded wrapper output.
      if (acceptedFinish) return completeFinish(acceptedFinish.id, acceptedFinish.answer);
      if (session.protocolFailure?.generation === generation && session.protocolFailure.attempts >= 3) {
        session.status = 'paused';
        session.reason = 'assistant_protocol_failure';
      }
      await save();
    }),
    onStepError: error => guard(async () => {
      // This is the secondary canonical timeline, not the dispatch/result journal.
      // A closed durable turn can yield without replaying its completed tools.
      if (!(error instanceof AssistantExecutionBoundaryError) || error.code !== 'assistant_log_failed') throw error;
      await ready();
      if (awaitingModel || executing || session.pending || confirmedSession.pending || outstanding().length ||
          !sameJson(session, confirmedSession)) return fatal();
      throw new AssistantExecutionBoundaryError('canonical_audit_unavailable');
    }),
  };
  return { boundary, getSession: () => structuredClone(session),
    getMessages: () => providerMessages(session, input.redact, generation), initialize,
    compact: async (objective, summarize) => {
      const data = await guard(async () => {
        await ready();
        if (awaitingModel || executing || session.pending || outstanding().length || acceptedFinish) return false;
        const archive = await compactRequirement(session, input, objective, active);
        // Commit a usable fallback BEFORE optional paid inference. A lost reply
        // cannot cause a second summary charge for this same prefix.
        if (archive) await save();
        return archive;
      });
      if (!data) return false;
      const brief = await summarize(data);
      if (brief) await guard(async () => {
        await ready();
        if (session.requirementMemory?.through !== data.end) return fatal();
        session.requirementMemory.brief = brief;
        session.requirementMemory.briefGeneration = generation;
        session.requirementMemory.briefInstructionIndex = data.latestCorrection?.index;
        await save();
      });
      return true;
    },
    finish: () => guard(async () => {
      await boundary.afterTurn([]);
      if (session.status === 'running') await checkpoint();
    }), controlTools, executeHarnessTool };
}