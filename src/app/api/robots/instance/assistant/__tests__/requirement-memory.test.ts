import { randomBytes, randomUUID } from 'node:crypto';
import { createSession } from '@/lib/harness/session';
import { createMemorySessionStore } from '@/lib/harness/memory-store';
import { createMemoryArtifactStore } from '@/lib/harness/artifact-store';
import { createRedactor } from '@/lib/harness/security';
import type { Message } from '@/lib/harness/types';
import { createRequirementExecutionBoundary } from '../requirement-execution-boundary';
import { historyLength, memoryBudget, memoryView, needsMemory, readSessionPage, type MemoryInput } from '../requirement-memory';
import { fitPlanContext, fitPlanWindow } from '@/lib/services/robot-instance/plan-context-view';
import { serializedBytes } from '@/lib/harness/engine-results';
import { readSegment } from '../requirement-archive';
import { memorySummarizer } from '../requirement-memory-inference';
import { readRequirementAssistantHost } from '../requirement-host';
import { runRequirementAssistantSlice } from '../requirement-session';

const mockAct = jest.fn(), mockTurn = jest.fn(), mockLog = jest.fn();
const mockBilling = { beforeDispatch: jest.fn(), settle: jest.fn(), failed: jest.fn() };
jest.mock('@/lib/custom-automation/ai-agent-executor', () => ({ AIAgentExecutor: class { act = mockAct; } }));
jest.mock('../assistant-context', () => ({ prepareAssistantContext: async () => ({
  executionOptions: { ai_model: 'openai/gpt-4o' }, systemPrompt: 'Workspace policy',
}) }));
jest.mock('../assistant-turn-core', () => ({ processAssistantTurn: (...args: any[]) => mockTurn(...args) }));
jest.mock('../requirement-instance-log', () => ({ writeRequirementInstanceLog: (...args: any[]) => mockLog(...args) }));
jest.mock('../requirement-billing', () => ({ createRequirementAssistantBilling: () => mockBilling }));

const brief = { goal: 'Compare prices by app', constraints: 'Do not publish', decisions: 'Use annual prices',
  progress: '17 prices reviewed', evidence: 'See observation [2]', unresolved: 'One update not verified', next: 'Verify existing records' };
const response = (value: unknown) => ({ text: JSON.stringify(value), steps: [{ finishReason: 'stop' }] });

async function fixture(objective = 'Audit app prices. Do not publish.') {
  const run = { siteId: randomUUID(), sessionId: randomUUID(), userId: randomUUID(), requirementId: randomUUID(),
    instanceId: randomUUID(), executionGeneration: 3, runId: randomUUID() };
  const store = createMemorySessionStore(), owner = randomUUID();
  const initial = createSession({ executionEnvironment: 'cloud', objective }, run.sessionId);
  initial.request.requirementId = run.requirementId;
  initial.request.cloudInstanceId = run.instanceId;
  await store.create(initial, run);
  const claimed = (await store.claim(run.sessionId, run.siteId, owner, 300))!;
  const privateText = randomBytes(24).toString('hex'), secret = randomBytes(24).toString('hex');
  const messages: Message[] = [...claimed.messages,
    { role: 'assistant', content: 'Decision: compare annual amounts', reasoningDetails: [{ text: privateText }],
      toolCalls: [{ id: 'write-1', name: 'update_records', arguments: JSON.stringify({ thought_process: privateText }) }] },
    { role: 'tool', toolCallId: 'write-1', content: JSON.stringify({ ok: false, error: { ambiguous: true, message: 'Check record A12' } }) },
    { role: 'assistant', content: '', toolCalls: [{ id: 'progress', name: 'requirement_progress',
      arguments: JSON.stringify({ message: '17 prices reviewed' }) }] },
    { role: 'tool', toolCallId: 'progress', content: JSON.stringify({ ok: true, output: { planId: 'plan-17' } }) },
    { role: 'assistant', content: `Bearer ${secret}` },
    ...Array.from({ length: 70 }, (_, i): Message => ({ role: 'assistant', content: '',
      reasoningDetails: [{ data: `native-${i}-${'x'.repeat(3500)}` }] })),
    { role: 'assistant', content: 'Last search', toolCalls: [{ id: 'recent', name: 'search', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'recent', content: '{"ok":true}' }];
  const session = await store.save({ ...claimed, messages, uncertainOperations: ['unknown-write'], turns: 319 }, run.siteId, owner);
  const input = { session, run, store, owner, tools: [], artifacts: createMemoryArtifactStore(store),
    signal: new AbortController().signal, assertExecution: jest.fn(async () => {}), redact: createRedactor([secret]),
    currentObjective: 'Audit annual amounts only. Do not publish.' };
  const adapter = createRequirementExecutionBoundary({ ...input, assertActive: input.assertExecution, writeLog: mockLog });
  return { ...input, adapter, privateText, secret };
}

beforeEach(() => { jest.resetAllMocks(); mockAct.mockResolvedValue(response(brief)); });

test('an autonomous turn receives semantic memory and recent batches, never a synthetic finish or public summary', async () => {
  const f = await fixture();
  const sent = jest.fn();
  mockTurn.mockImplementationOnce(async (context, messages) => {
    sent(messages);
    const host = readRequirementAssistantHost(context)!;
    expect(await host.refreshContext()).toContain(f.currentObjective);
    const args = { outcome: 'implemented', summary: 'Only the final answer' };
    await host.boundary.beforeModel({ messages, tools: [], maxOutputTokens: 500, system: '' });
    await host.boundary.onModelMessage({ role: 'assistant', tool_calls: [{ id: 'finish',
      function: { name: 'finish_task', arguments: JSON.stringify(args) } }] });
    await host.boundary.executeTool({ id: 'finish', name: 'finish_task', args },
      () => host.tools.find(t => t.name === 'finish_task').execute(args));
    await host.boundary.afterTurn([]);
    return { isDone: true };
  });
  const result = await runRequirementAssistantSlice(f);
  expect(mockAct).toHaveBeenCalledTimes(1);
  const options = mockAct.mock.calls[0][0];
  expect(options).toMatchObject({ tools: [], maxIterations: 1, executionBoundary: { singleProviderAttempt: true, billing: mockBilling } });
  expect(options.prompt).toContain(f.currentObjective);
  for (const marker of ['unknown effect', 'Check record A12', '17 prices reviewed', 'plan-17']) expect(options.prompt).toContain(marker);
  for (const marker of [f.secret, f.privateText, 'thought_process', 'reasoningDetails']) expect(options.prompt).not.toContain(marker);
  const view = sent.mock.calls[0][0];
  expect(view[0].content).toContain(brief.decisions);
  expect(view[0].content).toContain(brief.next);
  expect(view.slice(-2)).toMatchObject([{ tool_calls: [{ id: 'recent' }] }, { tool_call_id: 'recent' }]);
  expect(result).toMatchObject({ status: 'completed', turns: 320, uncertainOperations: ['unknown-write'],
    requirementMemory: { brief }, assistantAuditCursor: f.session.messages.length + 2 });
  expect(result.messages.length).toBeLessThan(f.session.messages.length);
  expect(mockLog.mock.calls.map(([, event]) => event.details?.message_index)).toContain(f.session.messages.length);
  expect(JSON.stringify(mockLog.mock.calls)).not.toContain(brief.next);
});

test('cross-owner continuation reads original offsets, protects native metadata and distinguishes archived replays from collisions', async () => {
  const f = await fixture();
  await f.adapter.initialize();
  await f.adapter.compact(f.currentObjective, async () => brief);
  await f.store.release(f.session.id, f.run.siteId, f.owner);
  const owner = randomUUID(), artifacts = createMemoryArtifactStore(f.store);
  const session = (await f.store.claim(f.session.id, f.run.siteId, owner, 300))!;
  const host = { ...f, session, owner, artifacts };
  const memory = session.requirementMemory!;
  expect(memoryView(session)[0].content).toContain(brief.progress);
  expect(historyLength(session)).toBe(f.session.messages.length);
  const page = await readSessionPage(session, host, { offset: 1, limit: 2 }, 'lookup');
  expect(page.output).toMatchObject({ total: f.session.messages.length, nextOffset: 3,
    messages: [{ index: 1, content: f.session.messages[1].content }, { index: 2, toolCallId: 'write-1' }] });
  expect(JSON.stringify(page)).not.toContain(f.privateText);
  expect(await artifacts.read(session.id, f.run.siteId, owner, memory.segments[0].id, 8, 100)).toBeNull();
  const last = await readSessionPage(session, host, { offset: memory.through - 1, limit: 10 }, 'lookup');
  expect(last.output.nextOffset).toBe(memory.through);
  const recent = await readSessionPage(session, host, { offset: memory.through, limit: 1 }, 'lookup');
  expect(recent.output.messages[0].index).toBe(memory.through);
  const next = createRequirementExecutionBoundary({ ...host, assertActive: f.assertExecution, writeLog: mockLog });
  await next.initialize();
  const args = { message: '17 prices reviewed' };
  await next.boundary.beforeModel({ messages: next.getMessages(), tools: [], maxOutputTokens: 200, system: '' });
  await next.boundary.onModelMessage({role:'assistant',tool_calls:[{id:'progress',function:{
    name:'requirement_progress',arguments:JSON.stringify(args)}}]});
  const execute = jest.fn();
  expect(await next.boundary.executeTool({id:'progress',name:'requirement_progress',args},execute))
    .toMatchObject({executed:false,error:{code:'TOOL_CALL_ALREADY_EXECUTED',effectStarted:false}});
  expect(execute).not.toHaveBeenCalled();
  await next.boundary.afterTurn([]);
  expect(next.getSession().status).toBe('running');
  await next.boundary.beforeModel({ messages: next.getMessages(), tools: [], maxOutputTokens: 200, system: '' });
  await expect(next.boundary.onModelMessage({ role: 'assistant', tool_calls: [{ id: 'write-1', function: {
    name: 'update_records', arguments: '{}' } }] })).rejects.toMatchObject({ name: 'RecoveryError' });
});

test('lost archive acknowledgement retains the original checkpoint and never dispatches summary or work', async () => {
  const f = await fixture();
  jest.spyOn(f.artifacts, 'readTranscript').mockResolvedValue('wrong segment');
  await expect(runRequirementAssistantSlice(f)).rejects.toMatchObject({ name: 'RecoveryError' });
  const saved = await f.store.load(f.session.id, f.run.siteId);
  expect(saved?.requirementMemory).toBeUndefined();
  expect(saved?.messages).toHaveLength(f.session.messages.length);
  expect(mockAct).not.toHaveBeenCalled();
  expect(mockTurn).not.toHaveBeenCalled();
});

test('a failed summarizer keeps useful observations and original references, without a paid retry', async () => {
  const f = await fixture();
  await f.adapter.initialize();
  f.adapter.boundary.billing = mockBilling;
  mockAct.mockResolvedValueOnce(response({ goal: 'incomplete' }));
  const summarize = memorySummarizer(f.run, undefined, f.adapter.boundary, f.assertExecution, f.redact);
  await f.adapter.compact(f.currentObjective, summarize);
  const saved = (await f.store.load(f.session.id, f.run.siteId))!;
  expect(saved.requirementMemory?.brief).toBeUndefined();
  expect(memoryView(saved)[0].content).toContain('Check record A12');
  expect(memoryView(saved)[0].content).toContain('17 prices reviewed');
  expect(needsMemory(saved, await memoryBudget(f.run.siteId, 'openai/gpt-4o'), '')).toBe(false);
  expect(mockAct).toHaveBeenCalledTimes(1);
});

test('billing uncertainty stops before another inference, leaving the fallback committed', async () => {
  const f = await fixture();
  const error = Object.assign(new Error('Unconfirmed'), { name: 'OpenRouterBillingError' });
  mockAct.mockRejectedValueOnce(error);
  await expect(runRequirementAssistantSlice(f)).rejects.toBe(error);
  expect(mockTurn).not.toHaveBeenCalled();
  expect((await f.store.load(f.session.id, f.run.siteId))?.requirementMemory?.through).toBeGreaterThan(0);
});

test('the next segment carries the earlier decisions, updated objective and absolute evidence references', async () => {
  const f = await fixture();
  await f.adapter.initialize();
  await f.adapter.compact(f.currentObjective, async () => brief);
  const prior = f.adapter.getSession();
  const updated = 'Review only the European region';
  const session = await f.store.save({ ...prior, messages: [...prior.messages,
    { role: 'user', content: updated }, ...Array.from({ length: 80 }, (_, i): Message => ({ role: 'assistant',
      content: i === 0 ? 'Changed currency to EUR' : '', reasoningDetails: [{ data: 'y'.repeat(2200) }] }))] },
  f.run.siteId, f.owner);
  const next = createRequirementExecutionBoundary({ ...f, session, assertActive: f.assertExecution, writeLog: mockLog });
  await next.initialize();
  const summarize = jest.fn(async () => ({ ...brief, next: 'Verify EUR prices' }));
  expect(await next.compact(updated, summarize)).toBe(true);
  expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ previous: brief, objective: updated,
    start: prior.requirementMemory!.through, observations: expect.arrayContaining([expect.stringContaining('Changed currency to EUR')]) }));
  const saved = next.getSession();
  expect(saved.requirementMemory?.segments).toHaveLength(2);
  expect(next.getMessages()[0].content).toContain('Verify EUR prices');
  const page = await readSessionPage(saved, f, { offset: f.session.messages.length, limit: 1 }, 'lookup');
  expect(page.output.messages[0].content).toBe(updated);
});

test('a 624-row session compacts before the model limit, keeping multi-call batches and their reasoning intact', async () => {
  const f = await fixture();
  const rows: Message[] = Array.from({ length: 208 }, (_, n): Message[] => [
    { role: 'assistant', content: `Observation ${n}`, reasoningDetails: [{ data: 'x'.repeat(3400) }],
      toolCalls: ['a', 'b'].map(suffix => ({ name: 'search', id: `${n}-${suffix}`, arguments: '{}' })) },
    ...['b', 'a'].map((suffix): Message => ({ role: 'tool', toolCallId: `${n}-${suffix}`,
      content: JSON.stringify({ ok: true, output: { title: `Price ${n}`, data: 'r'.repeat(2020) } }) })),
  ]).flat();
  const session = await f.store.save({ ...f.session, messages: rows }, f.run.siteId, f.owner);
  const budget = await memoryBudget(f.run.siteId, 'openai/gpt-6.2-sol');
  expect(needsMemory(session, budget, '')).toBe(true);
  const adapter = createRequirementExecutionBoundary({ ...f, session, assertActive: f.assertExecution, writeLog: mockLog });
  await adapter.initialize();
  await adapter.compact(f.currentObjective, async () => brief);
  const saved = adapter.getSession();
  expect(historyLength(saved)).toBe(624);
  expect(saved.requirementMemory!.through % 3).toBe(0);
  expect(saved.messages).toEqual(rows.slice(saved.requirementMemory!.through));
  expect(saved.messages[0].role).toBe('assistant');
  expect(saved.messages.length).toBeLessThan(400);
  expect(saved.turns).toBe(319);
});

test('a pause while summarizing cannot be overwritten by the old owner', async () => {
  const f = await fixture();
  await f.adapter.initialize();
  await expect(f.adapter.compact(f.currentObjective, async () => {
    await f.store.control(f.session.id, f.run.siteId, 'pause');
    return brief;
  })).rejects.toMatchObject({ code: 'session_lease_failed' });
  const current = await f.store.load(f.session.id, f.run.siteId);
  expect(current?.status).toBe('paused');
  expect(current?.requirementMemory?.brief).toBeUndefined();
});

test('neither an open model call nor a missing tool receipt allows compaction', async () => {
  const f = await fixture();
  await f.adapter.initialize();
  const summarize = jest.fn();
  await f.adapter.boundary.beforeModel({ system: '', messages: [], tools: [], maxOutputTokens: 300 });
  expect(await f.adapter.compact(f.currentObjective, summarize)).toBe(false);
  await f.adapter.boundary.onModelMessage({ role: 'assistant', tool_calls: [{ id: 'open', function: {
    name: 'update_records', arguments: '{}' } }] });
  expect(await f.adapter.compact(f.currentObjective, summarize)).toBe(false);
  expect(summarize).not.toHaveBeenCalled();
  expect(f.adapter.getSession().messages.at(-1)?.toolCalls?.[0].id).toBe('open');
});

async function adapterWith(f: Awaited<ReturnType<typeof fixture>>, messages: Message[]) {
  const current = (await f.store.load(f.session.id, f.run.siteId))!;
  const session = await f.store.save({ ...current, messages }, f.run.siteId, f.owner);
  const adapter = createRequirementExecutionBoundary({ ...f, session, assertActive: f.assertExecution, writeLog: mockLog });
  await adapter.initialize();
  return adapter;
}

test('summary blocks cover the middle of a repetitive history and fold decisions into later blocks after restart', async () => {
  const f = await fixture();
  const decision = 'Decision: exclude tax in all prices';
  const rows = Array.from({ length: 143 }, (_, i): Message => ({ role: 'assistant',
    content: i === 5 ? decision : `Review price changes ${i} ` + 'public sources. '.repeat(50) }));
  let adapter = await adapterWith(f, rows);
  const seen: number[] = [];
  const summarize = jest.fn(async (input: MemoryInput) => {
    for (const text of input.observations) seen.push(Number(/^\[(\d+)\]/.exec(text)![1]));
    if (input.block) expect(input.previous?.decisions).toBe(decision);
    return { ...brief, decisions: input.observations.some(o => o.includes(decision)) ? decision : input.previous!.decisions };
  });
  do {
    expect(await adapter.compact('Review price changes', summarize)).toBe(true);
    const saved = adapter.getSession();
    expect(saved.requirementMemory?.observations.join(' ')).toContain(decision);
    expect(saved.requirementMemory?.segments).toHaveLength(1);
    expect(summarize.mock.calls.length).toBeLessThan(10);
    adapter = await adapterWith(f, saved.messages);
  } while (adapter.getSession().requirementMemory?.segments[0].nextBlock !== undefined);
  expect(summarize.mock.calls.length).toBeGreaterThan(1);
  expect(seen).toEqual(rows.slice(0, -12).map((_, i) => i));
  expect(adapter.getMessages()[0].content).toContain(decision);
  expect(historyLength(adapter.getSession())).toBe(rows.length);
  const fallback = await adapterWith(await fixture(), rows);
  await fallback.compact('Review price changes', async () => undefined);
  const fitted = fitPlanContext(fallback.getMessages(), 4500, rows => Buffer.byteLength(JSON.stringify(rows)), true);
  expect(fitted[0].content).toContain(decision);
});

test('optional memory cannot turn a fitting request into an overflow on byte or token budgets', async () => {
  const f = await fixture();
  const rows = Array.from({ length: 143 }, (_, i): Message => ({ role: 'assistant',
    content: `Review price changes ${i} ` + 'public sources. '.repeat(50) }));
  const adapter = await adapterWith(f, [f.session.messages[0], ...rows]);
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  expect(bytes(fitPlanContext(adapter.getMessages(), 4500, bytes, true))).toBeLessThanOrEqual(4500);
  await adapter.compact(f.currentObjective, async () => brief);
  const full = adapter.getMessages();
  expect(bytes([full[0]])).toBeGreaterThan(4500);
  const current = { role: 'system' as const, content: f.currentObjective };
  const input = [current, ...full.map(m => ({ ...m }))];
  for (const fitted of [fitPlanContext(input, 4500, bytes, true),
    fitPlanWindow(input, { availableTokens: 2500, reservedOutputTokens: 300 }, 300, () => 40).messages]) {
    expect(bytes(fitted)).toBeLessThanOrEqual(4500);
    expect(fitted[0]).toEqual(current);
    expect(fitted[1].content).toContain(brief.decisions);
    expect(fitted.at(-1)?.content).toBe(rows.at(-1)?.content);
  }
  expect(adapter.getMessages()[0].content).toBe(full[0].content);
  expect(() => fitPlanContext([current, { role: 'user', content: full[0].content }], 4500, bytes)).toThrow();
});

test('a multi-part history batch is recoverable without splitting calls, losing Unicode or hitting the storage pause', async () => {
  const f = await fixture();
  const calls = Array.from({ length: 10 }, (_, n) => ({ id: `history-${n}`, name: 'read_session_history', arguments: '{"offset":0}' }));
  const rows: Message[] = [f.session.messages[0], { role: 'assistant', content: '', toolCalls: calls },
    ...calls.map((call): Message => ({ role: 'tool', toolCallId: call.id,
      content: JSON.stringify({ ok: true, output: { messages: [{ content: '🌱'.repeat(62500) }] } }) }))];
  const adapter = await adapterWith(f, rows);
  expect(serializedBytes(adapter.getSession())).toBeGreaterThan(2_400_000);
  expect(await adapter.compact(f.currentObjective, async () => brief)).toBe(true);
  const saved = adapter.getSession(), segment = saved.requirementMemory!.segments[0];
  expect(segment.more!.length).toBeGreaterThan(1);
  expect(await readSegment(f, saved.id, segment)).toEqual(rows);
  expect(saved.requirementMemory?.callIds).toEqual(calls.map(c => c.id));
  expect(historyLength(saved)).toBe(rows.length);
  const page = await readSessionPage(saved, f, { offset: 9, limit: 1 }, 'lookup');
  expect(page.output.messages[0]).toMatchObject({ index: 9, omitted: 'history_result' });
  await adapter.boundary.beforeModel({ system: '', messages: adapter.getMessages(), tools: [], maxOutputTokens: 100 });
  expect(adapter.getSession().status).toBe('running');
});

test('failure on a later part leaves every original row and no partial manifest', async () => {
  const f = await fixture();
  const calls = Array.from({ length: 4 }, (_, n) => ({ id: `read-${n}`, name: 'read_session_history', arguments: '{}' }));
  const rows: Message[] = [{ role: 'assistant', content: '', toolCalls: calls },
    ...calls.map((call): Message => ({ role: 'tool', toolCallId: call.id, content: 'x'.repeat(210000) }))];
  const adapter = await adapterWith(f, rows);
  const read = f.artifacts.readTranscript!;
  jest.spyOn(f.artifacts, 'readTranscript').mockImplementationOnce(read).mockResolvedValueOnce('incorrect');
  const summarize = jest.fn();
  await expect(adapter.compact(f.currentObjective, summarize)).rejects.toMatchObject({ name: 'RecoveryError' });
  const saved = await f.store.load(f.session.id, f.run.siteId);
  expect(saved?.messages).toEqual(rows);
  expect(saved?.requirementMemory).toBeUndefined();
  expect(summarize).not.toHaveBeenCalled();
});

test.each([false, true])('EUR → USD → EUR keeps the latest correction on fallback (new generation: %s)', async reopened => {
  const eur = 'Review only EUR prices', usd = 'Use USD instead';
  const f = await fixture(eur);
  const tail = Array.from({ length: 48 }, (): Message => ({ role: 'assistant', content: '', reasoningDetails: [{ data: 'x'.repeat(2000) }] }));
  const first = await adapterWith(f, [f.session.messages[0], { role: 'user', content: usd }, ...tail]);
  await first.compact(usd, async () => ({ ...brief, goal: usd }));
  const prior = first.getSession();
  expect(prior.requirementMemory?.lastInstruction).toBe(usd);
  if (reopened) f.run.executionGeneration++;
  const next = await adapterWith(f, [...prior.messages, { role: 'user', content: eur }, ...tail]);
  expect(next.getMessages()[0].content).not.toContain(usd);
  const summarize = jest.fn(async (_input: MemoryInput) => undefined);
  await next.compact(eur, summarize);
  const correction = { index: historyLength(prior), text: eur };
  expect(summarize.mock.calls[0][0].latestCorrection).toEqual(correction);
  expect(next.getSession().requirementMemory).toMatchObject({ lastInstruction: eur, instructionIndex: correction.index,
    briefGeneration: prior.requirementMemory!.generation });
  expect(next.getMessages()[0].content).toContain(eur);
  expect(next.getMessages()[0].content).not.toContain(usd);
});

test('a partial block yields to the next owned slice before any work or additional billing attempt', async () => {
  const f = await fixture();
  const rows = Array.from({ length: 220 }, (_, n): Message => ({ role: 'assistant',
    content: `Finding ${n}: ` + 'annual rate '.repeat(65) }));
  const adapter = await adapterWith(f, rows);
  const first = await runRequirementAssistantSlice({ ...f, session: adapter.getSession() });
  expect(first.status).toBe('running');
  expect(first.requirementMemory?.segments[0].nextBlock).toBeGreaterThan(0);
  expect(mockAct).toHaveBeenCalledTimes(1);
  expect(mockTurn).not.toHaveBeenCalled();
  const second = await runRequirementAssistantSlice({ ...f, session: first });
  expect(second.requirementMemory?.segments[0].nextBlock).toBeGreaterThan(first.requirementMemory!.segments[0].nextBlock!);
  expect(mockAct).toHaveBeenCalledTimes(2);
  expect(mockTurn).not.toHaveBeenCalled();
  expect(JSON.parse(mockAct.mock.calls[1][0].prompt).previous).toEqual(brief);
  expect(historyLength(second)).toBe(rows.length);
});