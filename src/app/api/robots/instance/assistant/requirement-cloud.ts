import { randomUUID, createHash } from 'node:crypto';
import { createSession } from '@/lib/harness/session';
import { createSessionStore } from '@/lib/harness/store';
import { createArtifactStore } from '@/lib/harness/artifact-store';
import { createRequirementTools } from '@/lib/harness/requirement-tools';
import { createCloudFileTools } from '@/lib/cloud-files/tools';
import { createRedactor } from '@/lib/harness/security';
import type { RequirementRun } from '@/lib/harness/requirement-types';
import type { HarnessTool } from '@/lib/harness/types';
import { runRequirementAssistantSlice } from './requirement-session';
import { assertToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import { AssistantExecutionBoundaryError } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { recordCycleDiagnostic, requirementCycleFailure } from './requirement-cycle-failure';
import { getExecutionRouting } from '@/lib/services/ai/customer-routing';

/** Canonical session/turn executor with no workspace, Git checkout or VM lease. */
export async function runCloudRequirementCycle(run: RequirementRun, objective: string,
  assertActive: () => Promise<void>, getContext: () => Promise<string>, context?: string) {
  const store = createSessionStore();
  await assertActive();
  let session = await store.load(run.sessionId, run.siteId);
  if (!session) {
    const initial = createSession({ objective: objective.slice(0, 24000), executionEnvironment: 'cloud',
      limits: { maxTurns: 100, maxOutputTokens: 4096, maxTotalTokens: 1000000, maxActiveMs: 3600000 } }, run.sessionId);
    initial.request.requirementId = run.requirementId;
    initial.request.executionRouting = getExecutionRouting(run.siteId);
    initial.request.cloudInstanceId = run.instanceId;
    await store.create(initial, { siteId: run.siteId, userId: run.userId });
  } else if (session.request.executionEnvironment !== 'cloud' || session.request.requirementId !== run.requirementId ||
      session.request.cloudInstanceId !== run.instanceId || session.workspace) {
    throw new Error('Requirement environment changed; existing execution requires reconciliation');
  }
  const owner = randomUUID();
  session = await store.claim(run.sessionId, run.siteId, owner, 300);
  if (!session) return { status: 'not_claimed', session: await store.load(run.sessionId, run.siteId) };
  const signal = AbortSignal.timeout(210000);
  const active = async () => { signal.throwIfAborted(); await assertActive(); await store.assertOwner(run.sessionId, run.siteId, owner, 300); };
  const scope = { siteId: run.siteId, userId: run.userId, instanceId: run.instanceId, requirementId: run.requirementId };
  const descriptors = createCloudFileTools(scope, active, { allowRequirementWrite: true });
  const operationIdentity = (callId: string) => {
    const hex = createHash('sha256').update(`${run.sessionId}:${callId}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
  const cloudTools: HarnessTool[] = descriptors.map(tool => ({
    name: tool.name, description: tool.description, parameters: tool.parameters,
    // Inspection does not edit the document, but dispatches a renderer and
    // persists a screenshot. An interrupted inspection is not a replayable read.
    effect: tool.name === 'prepare_cloud_image' || tool.name === 'inspect_cloud_file' || tool.name === 'write_cloud_file' ? 'write' : 'read',
    ...(tool.name === 'write_cloud_file' ? { recoveryPolicy: (args: Record<string, unknown>) => {
      // A fresh create call gets a different journal identity and can duplicate a
      // document. Only version-fenced edits are eligible for agent inspection.
      const versioned = typeof args.file_id === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.file_id)
        && typeof args.expected_version === 'number' && Number.isInteger(args.expected_version)
        && args.expected_version >= 1 && args.expected_version <= 2147483647;
      const edit = args.action === 'replace' ? typeof args.content === 'string' && args.changes === undefined
        : args.action === 'patch' && args.content === undefined && Array.isArray(args.changes)
          && args.changes.length > 0 && args.changes.length <= 100 && args.changes.every(change =>
            change && typeof change.old_text === 'string' && change.old_text.length > 0 && typeof change.new_text === 'string');
      // Execution still enforces the complete cloud schema and ownership checks.
      return versioned && edit ? 'inspect' as const : 'verify_external' as const;
    } } : {}),
    execute: async (args, context) => {
      // Durable tool-call identity, never a model argument. Retries retain it.
      const operationId = operationIdentity(context.operationId);
      const result = await createCloudFileTools(scope, active, { operationId: () => operationId, allowRequirementWrite: true })
        .find(candidate => candidate.name === tool.name)!.execute(args as any);
      if (tool.name !== 'write_cloud_file') {
        // Inspection must not disclose content or metadata after revocation.
        await active();
        await assertToolScreenAccess(tool.name, scope);
      }
      return JSON.parse(JSON.stringify(result));
    },
  }));
  try {
    const result = await runRequirementAssistantSlice({ session, store, owner, run, currentObjective: objective, context, tools: [
      ...cloudTools, ...await createRequirementTools({ run }),
    ], artifacts: createArtifactStore(), redact: createRedactor(), signal, assertExecution: active,
      assertRunBeforeLease: assertActive, getContext });
    // File receipts and publication retries are independent of the model's finish.
    return { status: result.status, session: result };
  } catch (error) {
    recordCycleDiagnostic(run, 'cloud', error);
    const failure = requirementCycleFailure(error);
    try {
      const current = await store.load(run.sessionId, run.siteId);
      if (!current) throw new AssistantExecutionBoundaryError('session_save_failed');
      if (current.status !== 'running') return { status: current.status, session: current };
      const uncertain = current.pending || (error instanceof Error && /Recovery|Billing/.test(error.name));
      const sliceExpired = signal.aborted && error === signal.reason && error instanceof DOMException && error.name === 'TimeoutError';
      current.status = failure?.status ?? (uncertain ? 'paused' : 'waiting');
      current.reason = failure?.reason ?? (uncertain ? 'assistant_execution_boundary_failed'
        : sliceExpired ? 'runtime_slice_expired' : 'cloud_runtime_unavailable');
      // Neither a new cron run ID nor a lease renewal is progress. Count only
      // unclassified failures, never successful turns or typed recovery yields.
      if (current.reason === 'cloud_runtime_unavailable') {
        const { cloudFailure: previous } = current;
        const generation = run.executionGeneration, messages = (current.requirementMemory?.through ?? 0) + current.messages.length;
        const attempts = previous?.generation === generation && previous.messages === messages
          ? previous.attempts + 1 : 1;
        current.cloudFailure = { generation, messages, attempts };
        if (attempts >= 3) {
          current.status = 'paused';
          current.reason = 'cloud_runtime_stalled';
        }
      } else delete current.cloudFailure;
      const saved = await store.save(current, run.siteId, owner);
      return { status: saved.status, session: saved };
    } catch {
      if (failure?.status === 'paused') throw error;
      throw new AssistantExecutionBoundaryError('session_save_failed');
    }
  } finally {
    await store.release(run.sessionId, run.siteId, owner);
  }
}