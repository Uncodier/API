import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { runCloudRequirementCycle } from '../requirement-cloud';
import { runRequirementAssistantSlice } from '../requirement-session';
import { writeRequirementInstanceLog } from '../requirement-instance-log';
import { createSessionStore } from '@/lib/harness/store';
import { MemorySessionStore } from '@/lib/harness/memory-store';
import { createSession } from '@/lib/harness/session';
import { createCloudFileTools } from '@/lib/cloud-files/tools';
import { createCloudFileStore } from '@/lib/cloud-files/store';
import { openWorkspace, adoptRequirementWorkspace } from '@/lib/harness/workspace';
import { buildRequirementProfile } from '@/lib/harness/requirement-profile';
import type { HarnessTool, ToolContext } from '@/lib/harness/types';
import { createRequirementExecutionBoundary } from '../requirement-execution-boundary';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import { assertToolScreenAccess, ToolScreenAccessDenied } from '@/app/api/agents/tools/router/screen-access';
import { AssistantExecutionBoundaryError } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { cycleRuntime } from './helpers/requirement-cycle-runtime';

jest.mock('../requirement-session', () => ({ runRequirementAssistantSlice: jest.fn() }));
jest.mock('../requirement-instance-log', () => ({ writeRequirementInstanceLog: jest.fn(async () => {}) }));
jest.mock('@/lib/harness/store', () => ({ ...jest.requireActual('@/lib/harness/store'), createSessionStore: jest.fn() }));
jest.mock('@/lib/harness/artifact-store', () => ({ createArtifactStore: jest.fn(() => ({})) }));
jest.mock('@/lib/harness/requirement-tools', () => ({ createRequirementTools: jest.fn(async () => []) }));
jest.mock('@/lib/cloud-files/tools', () => ({ createCloudFileTools: jest.fn() }));
jest.mock('@/lib/cloud-files/store', () => ({ createCloudFileStore: jest.fn() }));
jest.mock('@/app/api/agents/tools/router/screen-access', () => ({
  ...jest.requireActual('@/app/api/agents/tools/router/screen-access'), assertToolScreenAccess: jest.fn(async () => {}),
}));
jest.mock('@/lib/harness/workspace', () => ({ openWorkspace: jest.fn(), adoptRequirementWorkspace: jest.fn() }));
jest.mock('@/lib/harness/requirement-profile', () => ({ buildRequirementProfile: jest.fn() }));

function fixture() {
  const run = { requirementId: randomUUID(), siteId: randomUUID(), userId: randomUUID(), instanceId: randomUUID(),
    runId: randomUUID(), sessionId: randomUUID(), executionGeneration: 1 };
  const store = new MemorySessionStore();
  for (const method of ['create', 'claim', 'load', 'save', 'release', 'assertOwner'] as const) jest.spyOn(store, method);
  jest.mocked(createSessionStore).mockReturnValue(store);
  jest.mocked(assertToolScreenAccess).mockResolvedValue(undefined);
  jest.mocked(createCloudFileTools).mockImplementation(() => [{ name: 'write_cloud_file', description: 'Offline write',
    parameters: {}, execute: async () => ({ success: true }) }] as any);
  jest.mocked(runRequirementAssistantSlice).mockImplementation(async input => {
    await input.assertExecution!();
    return input.store.save({ ...input.session, turns: input.session.turns + 1,
      messages: [...input.session.messages, { role: 'assistant', content: 'Saved offline progress' }] }, run.siteId, input.owner);
  });
  const assertActive = jest.fn(async () => {});
  const getContext = jest.fn(async () => 'Scoped requirement context');
  return { run, store, assertActive, getContext, cycle: () => runCloudRequirementCycle(run, 'Write a document', assertActive, getContext) };
}

beforeEach(() => jest.clearAllMocks());

test.each(['cloud','workspace'] as const)('a confirmed instance denial pauses %s before starting the worker, not another retry',async environment=>{
  const f=fixture(), execute=jest.fn(), evaluateBudget=jest.fn();
  const runtime=cycleRuntime({store:f.store,environment,execute,evaluateBudget,
    assertRun:async()=>{throw new AssistantExecutionBoundaryError('instance_access_denied');}});
  expect(await runtime.run(f.run)).toMatchObject({status:'paused'});
  expect(runtime.finish).toHaveBeenCalledWith(f.run,'paused','assistant_execution_instance_access_denied',
    expect.stringContaining('execution access'),undefined);
  expect(execute).not.toHaveBeenCalled();
  expect(evaluateBudget).not.toHaveBeenCalled();
  expect(f.store.load).not.toHaveBeenCalled();
});

test('R7: only an acknowledged running session can transfer; losing the reply never triggers a second finish', async () => {
  const f = fixture();
  const runtime = cycleRuntime({ store: f.store, environment: 'cloud', execute: runCloudRequirementCycle });
  const handoff = jest.fn(async (version: number) => {
    expect(f.store.release).toHaveBeenCalled();
    expect(version).toBe((await f.store.load(f.run.sessionId, f.run.siteId))?.version);
    throw new Error('Lost transfer acknowledgement');
  });
  await expect(runtime.run(f.run, handoff)).rejects.toThrow('Lost transfer acknowledgement');
  expect(handoff).toHaveBeenCalledTimes(1);
  expect(runtime.finish).not.toHaveBeenCalled();
});

test('a completed Records task projects the inferred summary without a second Git or system reply', async () => {
  const f = fixture();
  const args = { summary: 'No pude verificar referencias de mercado para esos módulos.', outcome: 'unable' };
  jest.mocked(runRequirementAssistantSlice).mockImplementationOnce(async input => {
    const adapter = createRequirementExecutionBoundary({ ...input, assertActive: input.assertExecution,
      writeLog: event => writeRequirementInstanceLog(f.run, event) });
    await adapter.initialize();
    await adapter.boundary.beforeModel({ system: '', messages: adapter.getMessages(), tools: adapter.controlTools, maxOutputTokens: 100 });
    await adapter.boundary.onModelMessage({ role: 'assistant', content: '', tool_calls: [{ id: 'finish',
      function: { name: 'finish_task', arguments: JSON.stringify(args) } }] });
    await adapter.boundary.executeTool({ id: 'finish', name: 'finish_task', args },
      () => adapter.controlTools.find(tool => tool.name === 'finish_task').execute(args));
    await adapter.finish();
    return adapter.getSession();
  });
  const runtime = cycleRuntime({ store: f.store, environment: 'cloud', execute: runCloudRequirementCycle });
  expect(await runtime.run(f.run)).toMatchObject({ status: 'completed' });
  expect(runtime.finish).toHaveBeenCalledWith(f.run, 'completed', 'unable', args.summary, undefined);
  const answers = jest.mocked(writeRequirementInstanceLog).mock.calls.map(([, event]) => event)
    .filter(event => event.log_type === 'agent_action' && event.message.trim());
  expect(answers).toEqual([expect.objectContaining({ message: args.summary, details: expect.objectContaining({ source: 'finish_task' }) })]);
  expect(createCloudFileStore).not.toHaveBeenCalled();
  expect(runRequirementAssistantSlice).toHaveBeenCalledTimes(1);
});

test.each(['idle', 'interrupted', 'audit', 'boundary', 'billing'] as const)('cloud %s preserves operation fences without turning ordinary uncertainty into a global pause', async kind => {
  const f = fixture();
  const controller = new AbortController();
  const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  const pending = { call: { id: 'original', name: 'write_cloud_file', arguments: '{}' }, effect: 'write' as const, fingerprint: 'synthetic-write' };
  jest.mocked(runRequirementAssistantSlice).mockImplementationOnce(async input => {
    await input.store.save({ ...input.session, uncertainOperations: ['previous-uncertain-write'],
      ...(kind === 'interrupted' ? { pending } : {}) }, f.run.siteId, input.owner);
    if (kind === 'idle') { const timeout = new DOMException('Offline timeout', 'TimeoutError'); controller.abort(timeout); throw timeout; }
    if (kind === 'interrupted') throw new AssistantExecutionBoundaryError('canonical_slice_interrupted');
    if (kind === 'audit') throw new AssistantExecutionBoundaryError('canonical_audit_unavailable');
    if (kind === 'boundary') throw new AssistantExecutionBoundaryError('session_save_failed');
    throw Object.assign(new Error('Offline accounting failure'), { name: 'OpenRouterBillingError' });
  });
  try {
    const retryable = kind === 'idle' || kind === 'interrupted' || kind === 'audit';
    expect((await f.cycle()).status).toBe(retryable ? 'waiting' : 'paused');
    expect(await f.store.load(f.run.sessionId, f.run.siteId)).toMatchObject({
      uncertainOperations: ['previous-uncertain-write'],
      reason: { idle: 'runtime_slice_expired', interrupted: 'canonical_slice_interrupted', audit: 'canonical_audit_unavailable',
        boundary: 'assistant_execution_session_save_failed', billing: 'assistant_billing_unconfirmed' }[kind],
      ...(kind === 'interrupted' ? { pending } : {}),
    });
  } finally { timeoutSpy.mockRestore(); }
});

test('cloud cycle creates a repository-free session and delegates to the canonical assistant without a workspace/profile', async () => {
  const f = fixture();
  const result = await f.cycle();
  expect(result.status).toBe('running');
  expect(result.session).toMatchObject({ id: f.run.sessionId, request: { executionEnvironment: 'cloud', requirementId: f.run.requirementId,
    cloudInstanceId: f.run.instanceId } });
  expect(result.session?.request.repository).toBeUndefined();
  expect(result.session?.request.profile).toBeUndefined();
  expect(result.session?.workspace).toBeUndefined();
  expect(f.store.create).toHaveBeenCalledWith(expect.anything(), { siteId: f.run.siteId, userId: f.run.userId });
  expect(runRequirementAssistantSlice).toHaveBeenCalledWith(expect.objectContaining({ run: f.run, store: f.store, getContext: f.getContext,
    tools: [expect.objectContaining({ name: 'write_cloud_file', effect: 'write' })] }));
  expect(createCloudFileTools).toHaveBeenCalledWith({ siteId: f.run.siteId, userId: f.run.userId,
    instanceId: f.run.instanceId, requirementId: f.run.requirementId }, expect.any(Function), { allowRequirementWrite: true });
  expect(f.store.assertOwner).toHaveBeenCalled();
  expect(f.store.release).toHaveBeenCalledWith(f.run.sessionId, f.run.siteId, expect.any(String));
  expect(openWorkspace).not.toHaveBeenCalled();
  expect(adoptRequirementWorkspace).not.toHaveBeenCalled();
  expect(buildRequirementProfile).not.toHaveBeenCalled();
});

test.each(['canonical_audit_unavailable', 'session_save_failed'] as const)(
  'cycle diagnostics stay out of the user timeline for %s', async code => {
    const f = fixture();
    jest.mocked(runRequirementAssistantSlice).mockRejectedValueOnce(new AssistantExecutionBoundaryError(code));
    const expected = code === 'canonical_audit_unavailable'
      ? { status: 'waiting', reason: code }
      : { status: 'paused', reason: 'assistant_execution_session_save_failed' };
    const runtime = cycleRuntime({ store: f.store, environment: 'cloud', execute: runCloudRequirementCycle });
    const result = await runtime.run(f.run);
    expect(result).toMatchObject({ status: expected.status });
    expect(runtime.finish).toHaveBeenCalledTimes(1);
    expect(runtime.finish).toHaveBeenCalledWith(f.run, expected.status, expected.reason, expect.stringMatching(/^Work /), undefined);
    expect(writeRequirementInstanceLog).not.toHaveBeenCalled();
    expect(await f.store.load(f.run.sessionId, f.run.siteId)).toMatchObject(expected);
    expect(f.store.release).toHaveBeenCalledTimes(1);
    expect(runRequirementAssistantSlice).toHaveBeenCalledTimes(1);
  });

test('a repeated cloud outage pauses at the same checkpoint, not on a turn or run quota', async () => {
  const f = fixture();
  const runtime = cycleRuntime({ store: f.store, environment: 'cloud', execute: runCloudRequirementCycle });
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await f.store.control(f.run.sessionId, f.run.siteId, 'resume');
    f.run.runId = randomUUID();
    jest.mocked(runRequirementAssistantSlice).mockRejectedValueOnce(new Error('Internal diagnostic'));
    const status = attempt < 3 ? 'waiting' : 'paused';
    expect(await runtime.run(f.run)).toMatchObject({ status });
    expect(await f.store.load(f.run.sessionId, f.run.siteId)).toMatchObject({ status, cloudFailure: { attempts: attempt } });
    expect(runtime.notice).toHaveBeenCalledTimes(attempt < 3 ? 0 : 1);
  }
  expect(writeRequirementInstanceLog).not.toHaveBeenCalled();
  expect(runtime.finish).toHaveBeenLastCalledWith(f.run, 'paused', 'cloud_runtime_stalled', expect.stringMatching(/^Work paused/), undefined);
  expect(runtime.notice).toHaveBeenCalledWith(f.run, expect.objectContaining({ key: 'requirement-paused:1', log_type: 'system' }));
  expect(JSON.stringify(runtime.notice.mock.calls)).not.toContain('Internal diagnostic');
});

test.each(['load', 'save'] as const)('a lost cloud checkpoint %s never authorizes another automatic retry', async method => {
  const f = fixture();
  jest.mocked(runRequirementAssistantSlice).mockImplementationOnce(async () => {
    jest.mocked(f.store[method]).mockRejectedValueOnce(new Error('Checkpoint unavailable'));
    throw new Error('Offline outage');
  });
  await expect(f.cycle()).rejects.toMatchObject({ code: 'session_save_failed' });
  expect(f.store.release).toHaveBeenCalledTimes(1);
  expect(writeRequirementInstanceLog).not.toHaveBeenCalled();
});

test('new durable evidence or a new generation starts a fresh retry window', async () => {
  const f = fixture();
  for (const attempt of [1, 2, 3, 4]) {
    if (attempt > 1) await f.store.control(f.run.sessionId, f.run.siteId, 'resume');
    if (attempt === 3) f.run.executionGeneration++;
    jest.mocked(runRequirementAssistantSlice).mockImplementationOnce(async input => {
      if (attempt === 4) await input.store.save({ ...input.session, turns: 320,
        messages: [...input.session.messages, { role: 'assistant', content: 'Confirmed progress' }] }, f.run.siteId, input.owner);
      throw new Error('Offline outage');
    });
    expect(await f.cycle()).toMatchObject({ status: 'waiting', session: { cloudFailure: { attempts: attempt === 2 ? 2 : 1 } } });
  }
});

test('only a confirmed context pause may notify, and a notice outage cannot undo the pause', async () => {
  for (const lostFinish of [true, false]) {
    const f = fixture();
    const runtime = cycleRuntime({ store: f.store, environment: 'cloud', execute: runCloudRequirementCycle });
    jest.mocked(runRequirementAssistantSlice).mockRejectedValueOnce(new AssistantExecutionBoundaryError('context_overflow'));
    runtime.notice.mockRejectedValueOnce(new Error('Notice outage'));
    if (lostFinish) {
      runtime.finish.mockRejectedValueOnce(new Error('Unknown acknowledgement'));
      await expect(runtime.run(f.run)).rejects.toThrow('Unknown acknowledgement');
      expect(runtime.notice).not.toHaveBeenCalled();
    } else {
      expect(await runtime.run(f.run)).toMatchObject({ status: 'paused' });
      expect(runtime.notice).toHaveBeenCalledWith(f.run, expect.objectContaining({ message: expect.stringContaining('shorten') }));
    }
    expect(runtime.finish).toHaveBeenCalledTimes(1);
    expect(await f.store.load(f.run.sessionId, f.run.siteId)).toMatchObject({ status: 'paused', reason: 'assistant_execution_context_overflow' });
  }
});

test('continuation retains the same session, requirement binding and durable transcript', async () => {
  const f = fixture();
  await f.cycle();
  f.run.runId = randomUUID();
  const continued = await f.cycle();
  expect(f.store.create).toHaveBeenCalledTimes(1);
  expect(continued.session).toMatchObject({ id: f.run.sessionId, turns: 2 });
  expect(continued.session?.messages.map(message => message.content)).toEqual([
    'Write a document', 'Saved offline progress', 'Saved offline progress',
  ]);
  expect(jest.mocked(runRequirementAssistantSlice).mock.calls[1][0].session.turns).toBe(1);
});

test('cloud cycle passes scoped slice-start context and revised objective without replacing the session request', async () => {
  const f = fixture();
  await f.cycle();
  const runtime = cycleRuntime({ store: f.store, environment: 'cloud', execute: runCloudRequirementCycle });
  await runtime.run({ ...f.run, executionGeneration: 2, runId: randomUUID() });
  const slice = jest.mocked(runRequirementAssistantSlice).mock.calls.at(-1)![0];
  expect(slice).toMatchObject({ currentObjective: 'Offline task', context: 'Offline context',
    session: { id: f.run.sessionId, request: { objective: 'Write a document' } } });
  expect(f.store.create).toHaveBeenCalledTimes(1);
});

test('write operation UUID is host-owned and stable across retries and cycles, not supplied by model arguments', async () => {
  const f = fixture();
  await f.cycle();
  const tool = jest.mocked(runRequirementAssistantSlice).mock.calls[0][0].tools.find(tool => tool.name === 'write_cloud_file') as HarnessTool;
  const context: ToolContext = { sessionId: f.run.sessionId, operationId: randomUUID(), signal: new AbortController().signal, assertActive: f.assertActive };
  const args = { operation_id: randomUUID(), content: 'Offline document' };
  await tool.execute(args, context);
  await tool.execute({ ...args, operation_id: randomUUID() }, context);
  await f.cycle();
  const next = jest.mocked(runRequirementAssistantSlice).mock.calls[1][0].tools.find(tool => tool.name === 'write_cloud_file') as HarnessTool;
  await next.execute(args, context);
  await next.execute(args, { ...context, operationId: randomUUID() });
  const ids = jest.mocked(createCloudFileTools).mock.calls.flatMap(call => call[2]?.operationId ? [call[2].operationId()] : []);
  expect(ids).toHaveLength(4);
  expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(ids.slice(0, 3)).toEqual([ids[0], ids[0], ids[0]]);
  expect(ids[3]).not.toBe(ids[0]);
  expect(ids).not.toContain(args.operation_id);
});

test.each(['workspace', 'foreign-requirement', 'attached-workspace'])('binding mismatch %s fails closed before claim or execution', async mismatch => {
  const f = fixture();
  const session = createSession({ objective: 'Existing', executionEnvironment: 'cloud' }, f.run.sessionId);
  session.request.requirementId = f.run.requirementId;
  session.request.cloudInstanceId = f.run.instanceId;
  if (mismatch === 'workspace') session.request.executionEnvironment = 'workspace';
  if (mismatch === 'foreign-requirement') session.request.requirementId = randomUUID();
  if (mismatch === 'attached-workspace') session.workspace = { provider: 'vercel', id: randomUUID(), root: '/workspace' };
  jest.mocked(f.store.load).mockResolvedValue(session);
  await expect(f.cycle()).rejects.toThrow('requires reconciliation');
  expect(f.store.claim).not.toHaveBeenCalled();
  expect(runRequirementAssistantSlice).not.toHaveBeenCalled();
  expect(createCloudFileTools).not.toHaveBeenCalled();
});

test('an unclaimed cycle cannot execute tools or inference', async () => {
  const f = fixture();
  jest.mocked(f.store.claim).mockResolvedValue(null);
  expect((await f.cycle()).status).toBe('not_claimed');
  expect(runRequirementAssistantSlice).not.toHaveBeenCalled();
  expect(createCloudFileTools).not.toHaveBeenCalled();
});

test('archived runner replacement cannot adopt a cloud session pinned to the previous instance', async () => {
  const f = fixture();
  await f.cycle();
  const original = await f.store.load(f.run.sessionId, f.run.siteId);
  f.run.instanceId = randomUUID();
  jest.clearAllMocks();
  await expect(f.cycle()).rejects.toThrow('requires reconciliation');
  expect(f.store.claim).not.toHaveBeenCalled();
  expect(runRequirementAssistantSlice).not.toHaveBeenCalled();
  expect(createCloudFileTools).not.toHaveBeenCalled();
  expect(await f.store.load(f.run.sessionId, f.run.siteId)).toEqual(original);
});

test('canonical cloud adapters expose action-specific recovery policy, never reconciliation', async () => {
  const f = fixture();
  const realTools = jest.requireActual<typeof import('@/lib/cloud-files/tools')>('@/lib/cloud-files/tools');
  jest.mocked(createCloudFileTools).mockImplementation(realTools.createCloudFileTools);
  await f.cycle();
  const tools = jest.mocked(runRequirementAssistantSlice).mock.calls[0][0].tools;
  expect(tools.map(tool => tool.name).sort()).toEqual(['inspect_cloud_file', 'list_cloud_files', 'prepare_cloud_image', 'read_cloud_file', 'write_cloud_file']);
  for (const tool of tools) expect(tool).not.toHaveProperty('reconcile');
  expect(tools.find(tool => tool.name === 'inspect_cloud_file')).toMatchObject({ effect: 'write' });
  const policy = tools.find(tool => tool.name === 'write_cloud_file')!.recoveryPolicy;
  expect(typeof policy).toBe('function');
  if (typeof policy !== 'function') throw new Error('Expected host-owned policy function');
  const replace = { action: 'replace', file_id: randomUUID(), expected_version: 1, content: 'Updated' };
  const patch = { action: 'patch', file_id: randomUUID(), expected_version: 2, changes: [{ old_text: 'Old', new_text: 'New' }] };
  expect(policy(replace)).toBe('inspect');
  expect(policy(patch)).toBe('inspect');
  for (const args of [
    { action: 'create', name: 'notes.md', content: 'Draft' },
    { ...replace, action: 'create', recoveryPolicy: 'retry_safe' },
    { ...replace, file_id: 'not-a-file-id' }, { ...replace, expected_version: undefined },
    ...[0, -1, 1.5, '1', 2147483648].map(expected_version => ({ ...replace, expected_version })),
    { ...replace, content: undefined }, { ...patch, changes: [] },
    { ...patch, changes: [{ old_text: '', new_text: 'New' }] },
  ]) expect(policy(args)).toBe('verify_external');
  expect(createCloudFileStore).not.toHaveBeenCalled();
});

test.each([
  ['read_cloud_file', 'before'], ['read_cloud_file', 'after'],
  ['list_cloud_files', 'before'], ['list_cloud_files', 'after'],
  ['inspect_cloud_file', 'before'], ['inspect_cloud_file', 'after'],
] as const)('%s permission denied %s inspection never returns private content or metadata', async (name, phase) => {
  const f = fixture();
  const content = randomBytes(32).toString('hex');
  const revision = { file_id: randomUUID(), version: 1, name: `${randomUUID()}.md`, content,
    mime: 'text/markdown', bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex'),
    instance_id: f.run.instanceId, requirement_id: f.run.requirementId, git_status: 'committed' };
  const denied = new ToolScreenAccessDenied();
  const revoke = () => jest.mocked(assertToolScreenAccess).mockRejectedValue(denied);
  const read = jest.fn(async () => { if (phase === 'after') revoke(); return revision; });
  const list = jest.fn(async () => { if (phase === 'after') revoke(); return { files: [revision], next_offset: null }; });
  const write = jest.fn();
  const readOperation = jest.fn();
  const cloudStore = { read, list, write, readOperation };
  const realTools = jest.requireActual<typeof import('@/lib/cloud-files/tools')>('@/lib/cloud-files/tools');
  jest.mocked(createCloudFileTools).mockImplementation((scope, active, options) =>
    realTools.createCloudFileTools(scope, active, { ...options, store: cloudStore as any }));
  if (phase === 'before') revoke();
  let rejection: unknown;
  let result: unknown;
  jest.mocked(runRequirementAssistantSlice).mockImplementation(async input => {
    const tool = input.tools.find(tool => tool.name === name)!;
    try {
      result = await tool.execute(name === 'list_cloud_files' ? {} : { file_id: revision.file_id, version: 1 },
        { sessionId: input.session.id, operationId: randomUUID(), signal: input.signal, assertActive: f.assertActive });
    } catch (error) { rejection = error; }
    return input.session;
  });
  expect((await f.cycle()).status).toBe('running');
  expect(rejection).toBe(denied);
  expect(result).toBeUndefined();
  expect(name === 'list_cloud_files' ? list : read).toHaveBeenCalledTimes(phase === 'before' ? 0 : 1);
  expect(assertToolScreenAccess).toHaveBeenLastCalledWith(name, { siteId: f.run.siteId, userId: f.run.userId,
    instanceId: f.run.instanceId, requirementId: f.run.requirementId });
  expect(write).not.toHaveBeenCalled();
  expect(readOperation).not.toHaveBeenCalled();
  const exposed = JSON.stringify({ result, rejection, session: await f.store.load(f.run.sessionId, f.run.siteId),
    logs: jest.mocked(writeRequirementInstanceLog).mock.calls });
  for (const value of [content, revision.file_id, revision.name, revision.sha256]) expect(exposed).not.toContain(value);
});

test('canonical execution failure preserves the session, releases ownership and never logs credential details', async () => {
  const f = fixture();
  const secret = randomBytes(32).toString('hex');
  jest.mocked(runRequirementAssistantSlice).mockRejectedValue(new Error(`Bearer ${secret}`));
  const diagnostic = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await f.cycle()).toMatchObject({ status: 'waiting', session: { id: f.run.sessionId, reason: 'cloud_runtime_unavailable' } });
    expect(diagnostic).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ runId: f.run.runId, phase: 'cloud' }));
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(secret);
  } finally { diagnostic.mockRestore(); }
  expect(f.store.release).toHaveBeenCalledTimes(1);
  expect(writeRequirementInstanceLog).not.toHaveBeenCalled();
  expect(JSON.stringify(jest.mocked(writeRequirementInstanceLog).mock.calls)).not.toContain(secret);
  expect(JSON.stringify(await f.store.load(f.run.sessionId, f.run.siteId))).not.toContain(secret);
});

test('direct cloud catalog descriptors dispatch through the canonical boundary exactly once with the host operation UUID', async () => {
  const f = fixture();
  const originalCallId = randomUUID();
  const args = { action: 'create', name: 'notes.md', content: 'Private offline document' };
  const revision = { file_id: randomUUID(), version: 1, name: args.name, content: args.content,
    mime: 'text/markdown', bytes: Buffer.byteLength(args.content), sha256: createHash('sha256').update(args.content).digest('hex'),
    instance_id: f.run.instanceId, requirement_id: f.run.requirementId, git_status: 'committed', state: 'created' };
  const write = jest.fn(async (_scope: unknown, _input: unknown) => revision);
  jest.mocked(createCloudFileStore).mockReturnValue({ write } as any);
  const realTools = jest.requireActual<typeof import('@/lib/cloud-files/tools')>('@/lib/cloud-files/tools');
  jest.mocked(createCloudFileTools).mockImplementation((scope, assertActive, options) =>
    realTools.createCloudFileTools(scope, assertActive, { ...options, store: { write } as any }));
  const { routeTools } = loadRuntimeModule<typeof import('@/app/api/agents/tools/router/assistantProtocol')>(
    'src/app/api/agents/tools/router/assistantProtocol.ts', {
      './router-wire': jest.requireActual('@/app/api/agents/tools/router/router-wire'),
      '@/lib/tools/platform-knowledge': jest.requireActual('@/lib/tools/platform-knowledge'),
      '@/lib/tools/screen-relevance': jest.requireActual('@/lib/tools/screen-relevance'),
      '@/lib/tools/public-input-schema': jest.requireActual('@/lib/tools/public-input-schema'),
      '@/lib/tools/schema-guidance': jest.requireActual('@/lib/tools/schema-guidance'),
      '@/lib/tools/argument-contract': jest.requireActual('@/lib/tools/argument-contract'),
      './search-context': jest.requireActual('@/app/api/agents/tools/router/search-context'),
      '@/lib/connectors/tool-resolver': jest.requireActual('@/lib/connectors/tool-resolver'),
      './tool-categories': loadRuntimeModule('src/app/api/agents/tools/router/tool-categories.ts', {}),
      './tool-routing-policy': jest.requireActual('@/app/api/agents/tools/router/tool-routing-policy'),
      '@/lib/services/embeddings-service': {},
      '../catalog_commerce/batch-admin-tool': { bindCatalogBatchActor: (tool: unknown) => tool },
      './screen-access': { loadToolScreenAccess: async () => ({ isAdmin: true, blockedScreens: [] }),
        canUseToolScreen: () => true, assertToolScopeArgs: () => {}, guardToolScreen: (tool: unknown) => tool },
    });
  jest.mocked(runRequirementAssistantSlice).mockImplementation(async input => {
    const adapter = createRequirementExecutionBoundary({ ...input, assertActive: input.assertExecution,
      writeLog: async () => {}, artifacts: {
        reserve: async () => {},
        put: async (_session, _site, _owner, id, text) => ({ id, chars: text.length, bytes: Buffer.byteLength(text) }),
        read: async () => null,
      } });
    await adapter.initialize();
    // These are the same host wrapper descriptors built by requirement-session.ts.
    const wrappers = input.tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters,
      execute: (value: any) => adapter.executeHarnessTool(tool.name, value) }));
    const routed = routeTools([...wrappers, { name: 'offline_unrelated', description: '', parameters: {}, execute: async () => ({}) }],
      { siteId: f.run.siteId, userId: f.run.userId });
    const cloudNames = ['inspect_cloud_file', 'list_cloud_files', 'prepare_cloud_image', 'read_cloud_file', 'write_cloud_file'];
    for (const name of cloudNames) expect(routed.filter(tool => tool.name === name)).toHaveLength(1);
    const router = routed.find(tool => tool.name === 'tools')!;
    const listing = await router.execute({ action: 'list' });
    for (const name of cloudNames) {
      expect(listing.tools.map((tool: any) => tool.name)).not.toContain(name);
      expect(await router.execute({ action: 'call', name, args: JSON.stringify(args) })).toMatchObject({ success: false });
    }
    expect(write).not.toHaveBeenCalled();
    await adapter.boundary.beforeModel({ system: 'Offline canonical turn', messages: adapter.getMessages(), tools: routed, maxOutputTokens: 100 });
    await adapter.boundary.onModelMessage({ role: 'assistant', content: '', tool_calls: [{ id: originalCallId, type: 'function',
      function: { name: 'write_cloud_file', arguments: JSON.stringify(args) } }] });
    const direct = routed.find(tool => tool.name === 'write_cloud_file')!;
    const callback = jest.fn(() => direct.execute(args));
    expect(await adapter.boundary.executeTool({ id: originalCallId, name: 'write_cloud_file', args }, callback))
      .toMatchObject({ ok: true, output: { file_id: revision.file_id, version: 1, saved: true, state: 'created' } });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(adapter.getSession().pending).toBeUndefined();
    expect(adapter.getSession().messages.at(-1)).toMatchObject({ role: 'tool', toolCallId: originalCallId });
    await adapter.boundary.afterTurn([]);
    return adapter.getSession();
  });
  expect((await f.cycle()).status).toBe('running');
  const hash = createHash('sha256').update(`${f.run.sessionId}:${originalCallId}`).digest('hex');
  const operationId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith({ siteId: f.run.siteId, userId: f.run.userId, instanceId: f.run.instanceId,
    requirementId: f.run.requirementId }, { ...args, operation_id: operationId });
  expect(openWorkspace).not.toHaveBeenCalled();
});