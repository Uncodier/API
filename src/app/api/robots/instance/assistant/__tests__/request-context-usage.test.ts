import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { estimateInputBreakdown } from '@/lib/services/robot-instance/instance-context-budget';
import { RequestCatalog } from '../request-catalog';
import { runRequestAssistant, type RequestTurn } from '../request-assistant';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@/lib/services/ai/openrouter', () => ({
  ...jest.requireActual('@/lib/services/ai/openrouter'), createOpenRouterClient: jest.fn(),
}));
jest.mock('@/lib/services/billing/openrouter-usage-billing', () => ({ chargeOpenRouterUsage: jest.fn() }));
jest.mock('@/lib/services/billing/CreditService', () => ({ CreditService: { requireAssistantInferenceCredits: jest.fn() } }));
jest.mock('@/lib/services/robot-instance/assistant-executor-legacy', () => ({}));
jest.mock('@/lib/services/robot-instance/instance-context-inference', () => ({}));
jest.mock('@/lib/status/telemetry', () => ({ recordTelemetry: jest.fn() }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn() } }));

const site = randomUUID(), instance = randomUUID(), model = 'openai/gpt-6.3-astra';
const marker = randomUUID();
const create = jest.fn();
const rpc = supabaseAdmin.rpc as jest.Mock;
const answer = { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done' } }] };

async function flushMeasurement() {
  expect(rpc).not.toHaveBeenCalled();
  expect(after).toHaveBeenCalledTimes(1);
  const callback = jest.mocked(after).mock.calls[0][0];
  if (typeof callback !== 'function') throw Error('Expected deferred work');
  await callback();
}

function turn(): RequestTurn {
  return {
    context: {
      instance: { id: instance }, systemPrompt: `Instructions ${marker}`,
      executionOptions: { instance_id: instance, site_id: site, ai_provider: 'openrouter', ai_model: model },
    } as RequestTurn['context'],
    messages: [{ role: 'user', content: marker }], signal: new AbortController().signal,
    assertActive: async () => {}, tools: async () => [], receipt: async () => undefined,
    ordinary: new RequestCatalog([], () => undefined, () => {}),
  };
}

beforeEach(() => {
  jest.mocked(after).mockReset();
  create.mockReset();
  rpc.mockReset().mockResolvedValue({ error: null });
  jest.mocked(createOpenRouterClient).mockReturnValue({ chat: { completions: { create } } } as any);
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(Error('Unexpected network access'));
  for (const key of ['log', 'warn', 'error'] as const) jest.spyOn(console, key).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it('saves only the final fitted Ask input and provider counts, not the sum or private tool data', async () => {
  const input = turn();
  input.ordinary!.tools.push({ name: 'lookup', description: marker, parameters: { type: 'object', properties: {} },
    execute: async () => ({ success: true, text: marker }) });
  create.mockResolvedValueOnce({ usage: { prompt_tokens: 120, completion_tokens: 12, total_tokens: 132 },
    choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [
      { id: randomUUID(), type: 'function', function: { name: 'lookup', arguments: '{}' } },
    ] } }] }).mockResolvedValueOnce({ ...answer, usage: { prompt_tokens: 310, completion_tokens: 17, total_tokens: 327 } });
  await expect(runRequestAssistant(input)).resolves.toMatchObject({ text: 'Done' });
  expect(create).toHaveBeenCalledTimes(2);
  const request = create.mock.calls[1][0];
  expect(request.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining(marker) });
  await flushMeasurement();
  expect(rpc).toHaveBeenCalledTimes(2);
  const stamp = { p_site_id: site, p_instance_id: instance, p_model: model, p_used_tokens: 310,
    p_source: 'provider', p_measured_at: expect.any(String) };
  expect(rpc).toHaveBeenNthCalledWith(1, 'record_instance_context_usage', { ...stamp, p_provider: 'openrouter',
    p_available_tokens: 1050000, p_reserved_output_tokens: 128000, p_output_tokens: 17 });
  expect(rpc).toHaveBeenNthCalledWith(2, 'record_instance_context_breakdown', { ...stamp, p_breakdown: {
    ...estimateInputBreakdown(input.context.systemPrompt, request.messages, request.tools),
    measuredAt: rpc.mock.calls[0][1].p_measured_at, source: 'provider', usedTokens: 310,
  } });
  expect(JSON.stringify(rpc.mock.calls)).not.toContain(marker);
});

it('estimates input when usage is missing and does not invent an output count', async () => {
  create.mockResolvedValueOnce(answer);
  await runRequestAssistant(turn());
  await flushMeasurement();
  expect(rpc).toHaveBeenCalledWith('record_instance_context_usage', expect.objectContaining({
    p_source: 'estimate', p_output_tokens: null, p_used_tokens: expect.any(Number),
  }));
  expect(rpc.mock.calls[0][1].p_used_tokens).toBeGreaterThan(0);
  expect(rpc.mock.calls[1][1].p_breakdown.estimatedInputTokens).toBe(rpc.mock.calls[0][1].p_used_tokens);
});

it('keeps the answer and never retries inference if metric storage fails', async () => {
  create.mockResolvedValueOnce(answer);
  rpc.mockRejectedValueOnce(Error('Storage unavailable'));
  await expect(runRequestAssistant(turn())).resolves.toMatchObject({ text: 'Done' });
  await flushMeasurement();
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
});

it('does not publish a measurement for a rejected request', async () => {
  create.mockRejectedValueOnce(Error('Unavailable'));
  await expect(runRequestAssistant(turn())).rejects.toThrow();
  expect(after).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});

it('does not overwrite context after releasing the turn to another owner', async () => {
  const input = turn();
  input.checkpoint = async () => 'released';
  input.ordinary!.tools.push({ name: 'lookup', description: 'Read', parameters: { type: 'object', properties: {} },
    execute: async () => ({ success: true }) });
  create.mockResolvedValueOnce({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [
    { id: randomUUID(), type: 'function', function: { name: 'lookup', arguments: '{}' } },
  ] } }] });
  await expect(runRequestAssistant(input)).resolves.toMatchObject({ released: true });
  expect(after).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});

it('keeps the private follow-up handoff out of shared context metrics', async () => {
  const input = turn();
  input.ordinary!.tools.push(input.ordinary!.privateFollowupTool());
  create.mockResolvedValueOnce({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [
    { id: randomUUID(), type: 'function', function: { name: 'continue_private_answer', arguments: '{}' } },
  ] } }] });
  await expect(runRequestAssistant(input)).resolves.toMatchObject({ text: '' });
  expect(input.ordinary!.requestedFollowup()).toBe(true);
  expect(after).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});

it('uses the final provider model and its own window instead of the initial tools model', async () => {
  create.mockResolvedValueOnce({ ...answer, model: 'openai/gpt-4o', usage: { prompt_tokens: 400 } });
  await runRequestAssistant(turn());
  await flushMeasurement();
  expect(rpc.mock.calls[0][1]).toMatchObject({ p_model: 'openai/gpt-4o', p_available_tokens: 128000,
    p_reserved_output_tokens: 16384, p_used_tokens: 400, p_output_tokens: null });
  expect(rpc.mock.calls[1][1].p_model).toBe('openai/gpt-4o');
});

it('timestamps the measurement before deferral and rejects malformed provider model metadata', async () => {
  create.mockResolvedValueOnce({ ...answer, model: `unexpected ${marker}` });
  const now = jest.spyOn(Date.prototype, 'toISOString');
  await runRequestAssistant(turn());
  const deferredTime = '2099-01-01T00:00:00.000Z';
  now.mockReturnValue(deferredTime);
  await flushMeasurement();
  expect(rpc.mock.calls[0][1].p_measured_at).not.toBe(deferredTime);
  expect(rpc.mock.calls[0][1].p_model).toBe(model);
  expect(JSON.stringify(rpc.mock.calls)).not.toContain(marker);
});

it('does not queue a measurement when final resource verification rejects the answer', async () => {
  const input = turn();
  input.ordinary = new RequestCatalog([{ name: 'tools', description: 'Inspect', parameters: {},
    requestLocal: () => 'target', execute: async () => ({ success: true }) }], () => undefined, () => {}, true);
  input.validateCompletion = () => { throw Error('Unverified receipt'); };
  create.mockResolvedValueOnce(answer);
  await expect(runRequestAssistant(input)).rejects.toThrow('Unverified receipt');
  expect(after).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});

it.each([
  [{ prompt_tokens: 120 }, 'provider', null],
  [{ prompt_tokens: 120, completion_tokens: 0 }, 'provider', 0],
  [{ prompt_tokens: 120, completion_tokens: -1 }, 'provider', null],
  [{ completion_tokens: 17 }, 'estimate', 17],
] as const)('keeps reported zero distinct from unknown output: %j', async (usage, source, output) => {
  create.mockResolvedValueOnce({ ...answer, usage });
  await runRequestAssistant(turn());
  await flushMeasurement();
  expect(rpc.mock.calls[0][1]).toMatchObject({ p_source: source, p_output_tokens: output });
});

it('does not block delivery or write inline if the post-response scheduler is unavailable', async () => {
  jest.mocked(after).mockImplementationOnce(() => { throw Error('No request scope'); });
  create.mockResolvedValueOnce(answer);
  await expect(runRequestAssistant(turn())).resolves.toMatchObject({ text: 'Done' });
  expect(after).toHaveBeenCalledTimes(1);
  expect(rpc).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledTimes(1);
});