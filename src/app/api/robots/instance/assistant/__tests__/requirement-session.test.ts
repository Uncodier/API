import { randomUUID } from 'node:crypto';
import { createMemorySessionStore } from '@/lib/harness/memory-store';
import { createMemoryArtifactStore } from '@/lib/harness/artifact-store';
import { createSession, sessionRequestSchema } from '@/lib/harness/session';
import { createRedactor } from '@/lib/harness/security';
import { readRequirementAssistantHost } from '../requirement-host';
import { OpenRouterBillingError, RequirementCreditsExhaustedError } from '@/lib/services/billing/openrouter-usage-billing';

const prepare = jest.fn();
const processTurn = jest.fn();
const writeLog = jest.fn(async (..._args: any[]) => {});
jest.mock('../assistant-context', () => ({ prepareAssistantContext: (...args: any[]) => prepare(...args) }));
jest.mock('../assistant-turn-core', () => ({ processAssistantTurn: (...args: any[]) => processTurn(...args) }));
jest.mock('../requirement-instance-log', () => ({ writeRequirementInstanceLog: (...args: any[]) => writeLog(...args) }));
jest.mock('../requirement-billing', () => ({ createRequirementAssistantBilling: () => ({}) }));
import { runRequirementAssistantSlice } from '../requirement-session';

async function fixture(cloud = false) {
  const store = createMemorySessionStore();
  const run = { requirementId: randomUUID(), siteId: randomUUID(), userId: randomUUID(), instanceId: randomUUID(),
    sessionId: randomUUID(), runId: randomUUID(), executionGeneration: 2 };
  const initial = createSession(sessionRequestSchema.parse({ objective: 'Research without publishing.',
    ...(cloud ? { executionEnvironment: 'cloud' } : { repository: { url: 'https://example.test/repo.git' } }),
    limits: { maxTurns: 20, maxOutputTokens: 4096, maxTotalTokens: 1000000, maxActiveMs: 600000 } }), run.sessionId);
  initial.request.requirementId = run.requirementId;
  if (cloud) initial.request.cloudInstanceId = run.instanceId;
  await store.create(initial, run);
  const owner = randomUUID();
  const session = (await store.claim(initial.id, run.siteId, owner, 300))!;
  const context = { executionOptions: { instance_id: run.instanceId, site_id: run.siteId, user_id: run.userId },
    systemPrompt: 'Canonical assistant policy', initialMessage: initial.request.objective };
  prepare.mockResolvedValue(context);
  const assertExecution = jest.fn(async () => {
    if ((await store.load(run.sessionId, run.siteId))?.status !== 'running') throw new Error('Owner inactive');
  });
  return { store, run, session, owner, assistantContext: context, assertExecution,
    artifacts: createMemoryArtifactStore(store), tools: [], redact: createRedactor(),
    signal: new AbortController().signal, workspace: cloud ? undefined : { ref: { provider: 'vercel' as const, id: 'offline', root: '/workspace' } } as any };
}

beforeEach(() => { jest.clearAllMocks(); });

test('each boundary checks run access then renews the lease once; standalone checks still renew', async () => {
  const input = await fixture(true);
  const events: string[] = [];
  const renew = input.store.assertOwner.bind(input.store);
  jest.spyOn(input.store, 'assertOwner').mockImplementation(async (...args) => {
    events.push(`lease:${args[3]}`);
    await renew(...args);
  });
  const assertRunBeforeLease = async () => { events.push('run'); await input.assertExecution(); };
  const full = async () => {
    await assertRunBeforeLease();
    await input.store.assertOwner(input.session.id, input.run.siteId, input.owner, 300);
  };
  processTurn.mockResolvedValueOnce({ planContextOverflow: true });
  await expect(runRequirementAssistantSlice({ ...input, assertExecution: full, assertRunBeforeLease }))
    .rejects.toMatchObject({ code: 'context_overflow' });
  expect(events).toContain('lease:180');
  expect(events).toContain('lease:300');
  for (let i=0; i<events.length; i+=2) {
    expect(events[i]).toBe('run');
    expect(events[i+1]).toMatch(/^lease:(180|300)$/);
  }
});

test('a mandatory request overflow stops the slice before dispatch instead of spinning', async () => {
  const input = await fixture(true);
  processTurn.mockResolvedValueOnce({ planContextOverflow: true });
  await expect(runRequirementAssistantSlice(input)).rejects.toMatchObject({ code: 'context_overflow' });
  expect(processTurn).toHaveBeenCalledTimes(1);
  expect(writeLog).not.toHaveBeenCalled();
  expect(await input.store.load(input.run.sessionId, input.run.siteId)).toMatchObject({ turns: 0 });
});

test('cron uses canonical context and turns, durable logs and the same session; finish is not prose', async () => {
  const input = await fixture();
  const getContext = jest.fn(async () => 'Current authorized requirement snapshot');
  const checkpointStatuses: Array<string | undefined> = [];
  const onCheckpoint = jest.fn(async (context: any) => {
    await context.assertActive();
    checkpointStatuses.push((await input.store.load(input.run.sessionId, input.run.siteId))?.status);
  });
  processTurn.mockImplementation(async (context, messages) => {
    expect(context).toBe(input.assistantContext);
    const host = readRequirementAssistantHost(context)!;
    expect(host).toBeDefined();
    expect(host).not.toHaveProperty('maxOutputTokens');
    expect(await host.refreshContext()).toContain('Current authorized requirement snapshot');
    await host.boundary.beforeModel({ system: context.systemPrompt, messages, tools: host.tools, maxOutputTokens: 4096 });
    const args = { summary: 'No external publication performed.', outcome: 'partial' };
    await host.boundary.onModelMessage({ role: 'assistant', content: '', tool_calls: [
      { id: 'finish-once', type: 'function', function: { name: 'finish_task', arguments: JSON.stringify(args) } },
    ] });
    await host.boundary.executeTool({ id: 'finish-once', name: 'finish_task', args },
      () => host.tools.find(tool => tool.name === 'finish_task').execute(args));
    await host.boundary.afterTurn([]);
    return { messages, isDone: true };
  });
  const result = await runRequirementAssistantSlice({ ...input, getContext, onCheckpoint });
  expect(result.status).toBe('completed');
  expect(result.id).toBe(input.run.sessionId);
  expect(result.turns).toBe(1);
  expect(prepare).toHaveBeenCalledWith(input.run.instanceId, input.session.request.objective,
    input.run.siteId, input.run.userId, [], false, undefined, undefined, undefined, undefined,
    1, undefined, undefined, undefined, undefined,
    expect.objectContaining({ requirementId: input.run.requirementId, assertActive: input.assertExecution }));
  expect(writeLog).toHaveBeenCalled();
  expect(processTurn).toHaveBeenCalledTimes(1);
  expect(onCheckpoint).toHaveBeenCalledTimes(1);
  expect(checkpointStatuses).toEqual(['running']);
});

test('a cloud reopen presents the amended objective, continues from 1/99 and delivers only the new decision', async () => {
  const input = await fixture(true);
  const original = input.session.request.objective;
  const currentObjective = 'Update only the 99 existing records by ID. Verify the Notes.';
  const ids = Array.from({ length: 99 }, () => randomUUID());
  const writes: string[] = [ids[0]];
  const old = { summary: '1/99. 98 pending.', outcome: 'partial', disposition: 'final' };
  const session = { ...input.session, assistantExecutionVersion: 1, reason: 'partial',
    messages: [...input.session.messages,
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'first', name: 'update_records', arguments: JSON.stringify({ ids: [ids[0]] }) }] },
      { role: 'tool' as const, toolCallId: 'first', content: JSON.stringify({ ok: true, output: [ids[0]] }) },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'prior', name: 'finish_task', arguments: JSON.stringify(old) }] },
      { role: 'tool' as const, toolCallId: 'prior', content: JSON.stringify({ ok: true, output: old }), requirementGeneration: 0 }] };
  const saved = await input.store.save(session, input.run.siteId, input.owner);
  const update = jest.fn(async (args: { ids: string[] }) => {
    writes.push(...args.ids);
    return { ok: true, output: args.ids };
  });
  const toolTurn = (id: string, name: string, args: object) => async (context: any, messages: any[]) => {
    const host = readRequirementAssistantHost(context)!;
    expect(await host.refreshContext()).toContain(currentObjective);
    expect(messages[0].content).toBe(original);
    await host.boundary.beforeModel({ system: '', messages, tools: host.tools, maxOutputTokens: 200 });
    await host.boundary.onModelMessage({ role: 'assistant', content: '', tool_calls: [
      { id, function: { name, arguments: JSON.stringify(args) } },
    ] });
    expect(await host.boundary.executeTool({ id, name, args },
      () => host.tools.find(tool => tool.name === name).execute(args))).toMatchObject({ ok: true });
    await host.boundary.afterTurn([]);
    return { isDone: true };
  };
  processTurn.mockImplementationOnce(toolTurn('progress', 'requirement_progress', { target: 'message', message: old.summary }))
    .mockImplementationOnce(async (context, messages) => {
      const confirmed = JSON.parse(messages.find((row: any) => row.tool_call_id === 'first').content).output;
      return toolTurn('remaining', 'update_records', { ids: ids.filter(id => !confirmed.includes(id)) })(context, messages);
    })
    .mockImplementationOnce(toolTurn('answer', 'finish_task', { outcome: 'implemented', summary: 'New final answer' }));
  const slice = { ...input, currentObjective, session: saved,
    tools: [{ name: 'requirement_progress', effect: 'write' as const, parameters: {}, description: 'Offline progress', execute: async () => ({ ok: true }) },
      { name: 'update_records', effect: 'write' as const, parameters: {}, description: 'Offline records', execute: update }] };
  const result = await runRequirementAssistantSlice(slice);
  expect(prepare.mock.calls[0][1]).toBe(currentObjective);
  expect(result).toMatchObject({ status: 'completed', reason: 'implemented', turns: 3, request: { objective: original } });
  expect(result.messages.slice(0, session.messages.length)).toEqual(session.messages);
  expect(update).toHaveBeenCalledTimes(1);
  expect(writes).toEqual(ids);
  expect(writeLog.mock.calls.filter(([, event]) => event.details?.response_type === 'assistant_response')
    .map(([, event]) => event.message)).toEqual(['New final answer']);
});

test('a slice break with a long legacy transcript reaches the source checkpoint without copying history to logs', async () => {
  const input = await fixture();
  input.session.messages = Array.from({ length: 242 }, (_, index) => ({
    role: 'assistant' as const, content: `Historical observation ${index}`,
  }));
  input.session = await input.store.save(input.session, input.run.siteId, input.owner);
  const onCheckpoint = jest.fn(async (context: any) => { await context.assertActive(); });
  const result = await runRequirementAssistantSlice({ ...input, sliceMs: 0, onCheckpoint });
  expect(result.status).toBe('running');
  expect(result.messages).toEqual(input.session.messages);
  const saved = await input.store.load(input.run.sessionId, input.run.siteId);
  expect(saved).toMatchObject({ messages: input.session.messages, assistantAuditCursor: 242,
    turns: input.session.turns, allocatedTokens: input.session.allocatedTokens });
  expect(saved!.activeMs).toBeGreaterThanOrEqual(input.session.activeMs);
  expect(processTurn).not.toHaveBeenCalled();
  expect(writeLog).not.toHaveBeenCalled();
  expect(onCheckpoint).toHaveBeenCalledTimes(1);
  expect(onCheckpoint).toHaveBeenCalledWith(expect.objectContaining({ owner: input.owner, signal: input.signal }));
});

test('legacy pending effects stop before context/model/tools, without erasing counters or receipts', async () => {
  const input = await fixture();
  input.session.turns = 5;
  input.session.messages.push({ role: 'assistant', content: '', toolCalls: [{ id: 'old-send', name: 'publish', arguments: '{}' }] });
  input.session = await input.store.save(input.session, input.run.siteId, input.owner);
  await expect(runRequirementAssistantSlice(input)).resolves.toMatchObject({
    status: 'paused', reason: 'migration_pending_operation_requires_reconciliation',
  });
  expect(prepare).not.toHaveBeenCalled();
  expect(processTurn).not.toHaveBeenCalled();
  const saved = await input.store.load(input.run.sessionId, input.run.siteId);
  expect(saved?.status).toBe('paused');
  expect(saved?.turns).toBe(5);
  expect(saved?.messages.some(message => message.toolCalls?.[0]?.id === 'old-send')).toBe(true);
});

test.each([new RequirementCreditsExhaustedError(0.4), new OpenRouterBillingError()])('preserves terminal billing instance through the session: %s', async error => {
  const input = await fixture();
  processTurn.mockRejectedValueOnce(error);
  await expect(runRequirementAssistantSlice(input)).rejects.toBe(error);
  expect(processTurn).toHaveBeenCalledTimes(1);
});

test('bare creditExhausted result cannot establish reservation provenance', async () => {
  const input = await fixture();
  processTurn.mockResolvedValueOnce({ creditExhausted: true });
  const error = await runRequirementAssistantSlice(input).catch(error => error);
  expect(error.name).toBe('OpenRouterBillingError');
  expect(error).not.toBeInstanceOf(RequirementCreditsExhaustedError);
  expect(processTurn).toHaveBeenCalledTimes(1);
});