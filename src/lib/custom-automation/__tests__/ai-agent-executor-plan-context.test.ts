import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AIAgentExecutor, type Message } from '../ai-agent-executor';
import { estimatePromptTokens, estimateTokens } from '@/lib/services/robot-instance/instance-context-budget';
import * as budget from '@/lib/services/robot-instance/instance-context-budget';
import { fitPlanContext } from '@/lib/services/robot-instance/plan-context-view';
import { harness } from '@/app/api/robots/instance/assistant/__tests__/helpers/plan-exhaustion-runtime';
import { orphanStepHost } from '@/app/api/robots/instance/assistant/orphan-step-host';
import { loadExecutorRuntime } from '../test-helpers/load-executor-runtime';

const model = 'vendor/context-fixture';
const system = 'Mandatory rules, step objective and criteria. Keep the whole system.';
const call = (id: string) => ({ id, type: 'function' as const, function: { name: 'record',
  arguments: JSON.stringify({ action: 'list', limit: 10 }) } });
function batch(n: number, width: number, payload: string): Message[] {
  const calls = Array.from({ length: width }, (_, i) => call(`call-${n}-${i}`));
  return [{ role: 'assistant', tool_calls: calls, reasoning_details: [{ type: 'reasoning.encrypted', data: `state-${n}` }] },
    ...calls.toReversed().map(c => ({ role: 'tool' as const, name: 'record', tool_call_id: c.id,
      content: JSON.stringify({ success: true, data: { id: randomUUID(), preview: payload } }) }))];
}
const old = process.env.INSTANCE_CONTEXT_MODEL_LIMITS;
function capacity(tokens: number, outputTokens = 64) {
  process.env.INSTANCE_CONTEXT_MODEL_LIMITS = JSON.stringify({ [`openrouter:${model}`]: { contextTokens: tokens, outputTokens } });
}
function executor() { return new AIAgentExecutor({ model, apiKey: randomBytes(24).toString('hex') }); }
const completion = () => ({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'current finding' } }],
  usage: { prompt_tokens: 225, completion_tokens: 10, total_tokens: 235 } });
beforeEach(() => {
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network'));
  for (const method of ['warn', 'info', 'log', 'error'] as const) jest.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  if (old === undefined) delete process.env.INSTANCE_CONTEXT_MODEL_LIMITS; else process.env.INSTANCE_CONTEXT_MODEL_LIMITS = old;
  jest.restoreAllMocks();
});

it('AA-11: removes duplicate discovery batches only on the wire, preserving corrections, changed permissions, failures and write receipts',async()=>{
  const discovery=(id:string, tools:string[], success=true):Message[]=>[
    {role:'assistant',tool_calls:[{id,type:'function',function:{name:'tools',arguments:JSON.stringify({action:'list'})}}]},
    {role:'tool',name:'tools',tool_call_id:id,content:JSON.stringify({success,tools})},
  ];
  const names=Array.from({length:80},(_,n)=>`tool_${n}`);
  const repeated=Array.from({length:30},(_,n)=>discovery(`old-${n}`,names)).flat();
  const recent=discovery('latest',names);
  const preserved=[...batch(1,2,'confirmed receipt'),...discovery('denied',[],false),
    {role:'user' as const,content:'Keep the original destination.'},...discovery('changed',names.slice(2)),...recent];
  const task={role:'user' as const,content:'Read only'};
  const messages=[task,...repeated,...preserved];
  const agent=executor(), create=jest.fn().mockResolvedValue(completion());
  (agent as any).client.chat.completions.create=create;
  const result=await agent.act({system,messages,tools:[],conversationContextView:true});
  expect(create).toHaveBeenCalledTimes(1);
  const view=create.mock.calls[0][0].messages;
  expect(view).toEqual([{role:'system',content:system},task,...preserved]);
  expect(JSON.stringify(view).length).toBeLessThan(JSON.stringify(messages).length/5);
  expect(result.messages.slice(1,-1)).toEqual(messages);
});

it('fits owned conversation history before overflow without pruning corrections, latest receipts or durable rows', async () => {
  capacity(4000, 500);
  const task = {role: 'user' as const, content: 'Read only.'};
  const correction = {role: 'user' as const, content: 'Preserve the title.'};
  const recent = batch(45, 2, 'Latest evidence');
  const rows = [task, ...batch(0, 3, 'old'.repeat(5000)), correction, ...batch(1, 3, 'old'.repeat(5000)),
    {role: 'user' as const, content: 'No changes.'}, ...recent];
  const agent = executor(), create = jest.fn().mockResolvedValue(completion());
  (agent as any).client.chat.completions.create = create;
  const result = await agent.act({system, messages: rows, tools: [], conversationContextView: true, enforceContextBudget: true});
  const view = create.mock.calls[0][0].messages;
  expect(view.length).toBeLessThan(rows.length);
  expect(view).toContainEqual(task);
  expect(view).toContainEqual(correction);
  expect(view.slice(-recent.length)).toEqual(recent);
  expect(result.messages.slice(1, -1)).toEqual(rows);
});

it('fits the real request including schema/reserve; admission retry and billing see the view, durable host and next turn see every receipt', async () => {
  capacity(4500, 900);
  const discarded = randomBytes(32).toString('hex');
  const receipts = Array.from({ length: 45 }, (_, n) => batch(n, 3, `${discarded} - missing section / deleted field `.repeat(8))).flat();
  const latest = batch(46, 3, 'latest finding');
  const task = { role: 'user' as const, content: 'Execute exact step; preserve this whole instruction' };
  const followup = { role: 'user' as const, content: 'Follow-up instruction for the pending step:\nUse only confirmed rows' };
  const messages = [task, ...receipts, followup, ...latest];
  const before = structuredClone(messages);
  const agent = executor();
  const create = jest.fn().mockRejectedValueOnce(Object.assign(new Error('throttled'), { status: 429 })).mockResolvedValue(completion());
  (agent as any).client.chat.completions.create = create;
  const admission = jest.fn(), settle = jest.fn(), after = jest.fn(), onContextUsage = jest.fn();
  const boundary = { beforeModel: jest.fn(), executeTool: jest.fn(), onModelMessage: jest.fn(), afterTurn: after,
    billing: { beforeDispatch: admission, settle, failed: jest.fn() } };
  const options = { tools: [{ name: 'record', description: 'Look up scoped records. '.repeat(30), execute: jest.fn() }],
    schema: z.object({ finding: z.string() }), planContextView: true as const, enforceContextBudget: true,
    maxOutputTokens: 900, maxIterations: 1, system, messages, executionBoundary: boundary, onContextUsage };
  const first = await agent.act(options);
  expect(create).toHaveBeenCalledTimes(2);
  const req = create.mock.calls[0][0];
  expect(create.mock.calls[1][0]).toEqual(req);
  expect(boundary.beforeModel).toHaveBeenCalledTimes(2);
  expect(admission).toHaveBeenCalledTimes(1);
  expect(admission).toHaveBeenCalledWith(expect.objectContaining({ inputBytes: Buffer.byteLength(JSON.stringify(req)), maxOutputTokens: 900 }));
  expect(settle).toHaveBeenCalledTimes(1);
  expect(req.messages[0]).toEqual({ role: 'system', content: system });
  expect(req.messages[1]).toEqual(task);
  expect(req.messages).toContainEqual(followup);
  expect(req.messages.slice(-latest.length)).toEqual(latest);
  expect(req.tools).toHaveLength(1); expect(req.response_format.type).toBe('json_schema');
  expect(estimatePromptTokens(req.messages) + estimateTokens({ ...req, messages: undefined })).toBeLessThanOrEqual(4500 - 900);
  expect(req.messages.length).toBeLessThan(messages.length);
  expect(req.messages.some((m: Message) => m.role === 'user' && m.content?.includes('Partial plan history'))).toBe(true);
  for (let i = 0; i < req.messages.length; i++) if (req.messages[i].tool_calls) {
    const calls = req.messages[i].tool_calls;
    expect(req.messages.slice(i + 1, i + 1 + calls.length).map((r: Message) => r.tool_call_id).sort()).toEqual(calls.map((c: any) => c.id).sort());
  }
  expect(onContextUsage.mock.calls.every(([usage]) => usage.messages === req.messages)).toBe(true);
  expect(after).toHaveBeenCalledWith(first.messages);
  expect(messages).toEqual(before);
  expect(first.messages.slice(1, -1)).toEqual(before);
  expect(first.messages.some(m => m.content?.includes('Partial plan history'))).toBe(false);
  capacity(1_000_000);
  await agent.act({ ...options, messages: first.messages });
  expect(create.mock.calls[2][0].messages).toEqual(first.messages);
});

it('fits a long requirement transcript after a large tool turn without losing durable receipts', async () => {
  capacity(1_050_000, 128_000);
  const rules = 'Required instructions. '.repeat(2100);
  const task = { role: 'user' as const, content: 'Continue the audit from confirmed results.' };
  const prior = Array.from({ length: 310 }, (_, n) => batch(n, 1, 'x'.repeat(5100))).flat();
  const latest = batch(311, 1, 'latest evidence');
  latest[0].reasoning_details = [{ type: 'reasoning.encrypted', data: 'x'.repeat(48000) }];
  const messages = [task, ...prior, ...latest];
  const agent = executor(), create = jest.fn().mockResolvedValue(completion());
  (agent as any).client.chat.completions.create = create;
  const boundary = { beforeModel: jest.fn(), afterTurn: jest.fn(), executeTool: jest.fn(), onModelMessage: jest.fn(),
    requirementRun: { session_id: randomUUID(), run_id: randomUUID(), requirement_id: randomUUID() } };
  const options = { system: rules, messages, maxIterations: 1, executionBoundary: boundary, enforceContextBudget: true,
    tools: [{ name: 'record', description: 'Scoped tool. '.repeat(4000), execute: jest.fn() }] };
  expect(estimatePromptTokens([{ role: 'system', content: rules }, task, ...prior]) + estimateTokens(options.tools)).toBeLessThan(922_000);
  await expect(agent.act(options)).rejects.toMatchObject({ code: 'INSTANCE_CONTEXT_OVERFLOW' });
  expect(boundary.beforeModel).not.toHaveBeenCalled();
  const turn = await agent.act({ ...options, planContextView: true });
  expect(create).toHaveBeenCalledTimes(1);
  const request = create.mock.calls[0][0];
  expect(estimatePromptTokens(request.messages) + estimateTokens({ ...request, messages: undefined })).toBeLessThanOrEqual(922_000);
  expect(request.messages.slice(0, 2)).toEqual([{ role: 'system', content: rules }, task]);
  expect(request.messages.slice(-2)).toEqual(latest);
  expect(turn.messages.slice(1, -1)).toEqual(messages);
  expect(boundary.afterTurn).toHaveBeenCalledWith(turn.messages);
});

it('streaming consumes the same fitted view without altering canonical media or serializing private fields in omission notes', async () => {
  capacity(1200);
  const secret = randomBytes(16).toString('hex');
  const oldBatch = batch(1, 4, `ignored/deleted: ${secret}; success not verified `.repeat(160));
  const data = `data:image/png;base64,${randomBytes(128).toString('base64')}`;
  oldBatch.at(-1)!.content += data;
  const recent = batch(2, 2, 'kept');
  const messages: Message[] = [{ role: 'user', content: 'task' }, ...oldBatch, ...recent];
  const create = jest.fn().mockResolvedValue((async function* () {
    yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }], usage: completion().usage };
  })());
  const agent = executor(); (agent as any).client.chat.completions.create = create;
  const turn = await agent.act({ planContextView: true, system, messages, maxIterations: 1, maxOutputTokens: 128,
    tools: [], stream: true, onStreamStart: async () => 'id', onStreamChunk: async () => {} });
  const req = create.mock.calls[0][0];
  expect(req).toMatchObject({ stream_options: { include_usage: true } });
  expect(req.messages.slice(-recent.length)).toEqual(recent);
  expect(JSON.stringify(req)).not.toContain(secret); expect(JSON.stringify(req)).not.toContain(data);
  expect(JSON.stringify(req)).not.toContain('deleted');
  expect(JSON.stringify(turn.messages)).toContain(secret); expect(JSON.stringify(turn.messages)).toContain(data);
  expect(turn.messages.slice(1, -1)).toEqual(messages);
});

it('distinguishes a measured first-build overflow from an ordinary unscoped overflow; neither dispatches', async () => {
  capacity(700);
  const agent = executor(), create = jest.fn(), beforeDispatch = jest.fn(), beforeModel = jest.fn();
  (agent as any).client.chat.completions.create = create;
  const options = { system: 'mandatory instruction '.repeat(180), messages: [{ role: 'user' as const, content: 'task' }], tools: [],
    executionBoundary: { beforeModel, afterTurn: jest.fn(), executeTool: jest.fn(), onModelMessage: jest.fn(),
      billing: { beforeDispatch, failed: jest.fn(), settle: jest.fn() } }, maxIterations: 1, maxOutputTokens: 64, enforceContextBudget: true };
  const result = await agent.act({ ...options, planContextView: true });
  expect(result).toMatchObject({ planContextOverflow: true, text: '', steps: [], messages: [{ role: 'system', content: options.system }, ...options.messages] });
  await expect(agent.act(options)).rejects.toMatchObject({ code: 'INSTANCE_CONTEXT_OVERFLOW' });
  expect(create).not.toHaveBeenCalled(); expect(beforeModel).not.toHaveBeenCalled(); expect(beforeDispatch).not.toHaveBeenCalled();
});

it('does not launder a malformed oversized batch into a valid-looking history or safe overflow', () => {
  const malformed = batch(1, 2, 'x'.repeat(2000)).slice(0, -1);
  expect(() => fitPlanContext([{ role: 'user', content: 'task' }, ...malformed], 100, estimatePromptTokens)).toThrow('Invalid plan tool batch');
});

it('can fit even when the newest batch alone exceeds the window; the observation is not a reconstructed receipt', () => {
  const recent = batch(1, 2, 'useful recent evidence');
  const oversized = batch(2, 7, 'discarded content '.repeat(1600));
  const rows: Message[] = [{ role: 'system', content: system }, { role: 'user', content: 'objective' }, ...recent, ...oversized];
  const view = fitPlanContext(rows, 1000, estimatePromptTokens);
  expect(estimatePromptTokens(view)).toBeLessThanOrEqual(1000);
  expect(view.slice(0, 2 + recent.length)).toEqual(rows.slice(0, 2 + recent.length));
  expect(view.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('7 tool replies') });
  expect(view.at(-1)!.content).toContain('Not proof');
  expect(JSON.stringify(view)).not.toContain('discarded content');
  expect(rows.slice(-oversized.length)).toEqual(oversized);
});

it('does not project on an invented capacity or hide a provider overflow as proven pre-dispatch', async () => {
  delete process.env.INSTANCE_CONTEXT_MODEL_LIMITS;
  const agent = executor();
  const rejection = Object.assign(new Error('provider rejected the prompt'), { status: 400, code: 'context_length_exceeded' });
  const create = jest.fn().mockRejectedValue(rejection);
  (agent as any).client.chat.completions.create = create;
  const messages: Message[] = [{ role: 'user', content: 'objective' }, ...batch(1, 5, 'content '.repeat(4000))];
  // Model catalog is unavailable (the test fetch is offline); no known entry exists.
  await expect(agent.act({ messages, tools: [], system, maxIterations: 1, planContextView: true })).rejects.toBe(rejection);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].messages).toEqual([{ role: 'system', content: system }, ...messages]);
});

it.each(['manual','orphan'])('resumes %s Ask from complete tool receipts after sending a small provider view', async host => {
  capacity(8000);
  const h = harness();
  h.context.executionMode = 'harness';
  const ids = Array.from({length: 5}, () => randomUUID());
  const claim = { plan_id: ids[0], instance_id: ids[1], site_id: ids[2], user_id: ids[3], claim_id: ids[4] };
  Object.assign(h.context.executionOptions, { instance_id: claim.instance_id, site_id: claim.site_id, user_id: claim.user_id });
  Object.assign(h.context.instance, { user_id: claim.user_id });
  const orphan = host === 'orphan' ? claim : undefined;
  const action = orphan ? undefined : randomUUID();
  if (action) h.context.recoveryScope = { userMessageLogId: action } as never;
  Object.assign(h.persisted, { id: claim.plan_id, metadata: orphan ? { orphan_plan_action_id: randomUUID() } : {} });
  const earlier = [{ role: 'user', content: 'Perform the current step without repeating writes' },
    ...Array.from({ length: 32 }, (_, i) => batch(i, 4, JSON.stringify({ record_id: randomUUID(), content: 'item '.repeat(150) }))).flat()];
  Object.assign(h.persisted.steps[0], { status: 'in_progress', result: { assistant_execution: {
    version: 1, state: 'exhausted', resultContractVersion: 2, messages: earlier, turns: 32,
    ...(orphan && { orphan_plan_claim_id: orphan.claim_id }) } } });
  const { AIAgentExecutor: IsolatedExecutor } = loadExecutorRuntime(budget);
  const agent = new IsolatedExecutor({ model });
  const create = jest.fn().mockImplementation(async () => ({ ...completion(), choices: [{ finish_reason: 'tool_calls',
    message: { role: 'assistant', tool_calls: [call(randomUUID())] } }] }));
  (agent as any).client.chat.completions.create = create;
  h.processAssistantTurn.mockImplementation(async (ctx, messages) => {
    if (create.mock.calls.length) expect(messages).toEqual(h.persisted.steps[0].result.assistant_execution.messages ?? lastSaved);
    const result = await agent.act({ messages, system: ctx.systemPrompt, planContextView: true, enforceContextBudget: true,
      tools: [{ name: 'record', execute: async () => ({ success: true, records: [] }) }],
      executionBoundary: orphanStepHost(ctx)?.boundary, enforceSingleTurn: true, maxIterations: 1, maxOutputTokens: 128 });
    return { ...result, isDone: false };
  });
  const run = () => h.planSteps.executePlanStep(h.context, h.persisted, h.persisted.steps[0], action, ids[2], orphan);
  expect((await run()).executionStatus).toBe('checkpointed');
  const lastSaved = structuredClone(h.persisted.steps[0].result.assistant_execution.messages);
  expect(lastSaved.slice(1, -2)).toEqual(earlier);
  expect((await run()).executionStatus).toBe('checkpointed');
  expect(h.persisted.steps[0].result.assistant_execution.turns).toBe(34);
  expect(h.persisted.steps[0].result.assistant_execution.messages.slice(1, -4)).toEqual(earlier);
  for (const [req] of create.mock.calls) {
    expect(req.messages.length).toBeLessThan(earlier.length);
    expect(req.messages[0].content).toContain('CURRENT STEP');
    expect(req.messages[1]).toEqual(earlier[0]);
    expect(JSON.stringify(req.messages)).toContain('Partial plan history');
  }
  expect(create).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(h.persisted.steps[0].result.assistant_execution.messages)).not.toContain('Partial plan history');
});