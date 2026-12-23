import { executeAssistantStep } from '@/lib/services/robot-instance/assistant-executor';
import { randomUUID } from 'node:crypto';
import { hydrateMessageImages } from '@/lib/services/robot-instance/vision-message-images';
import { createStreamingLogCallbacks, createThinkingStreamLogCallbacks } from '@/lib/services/robot-instance/assistant-streaming-logs';
import { AIAgentExecutor } from '../ai-agent-executor';
import { AssistantExecutionBoundaryError, type AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { prepareNodeExecutionContext } from '@/lib/services/robot-instance/assistant-node-context';
import { createAssistantOnStepHandler } from '@/lib/services/robot-instance/assistant-logging';

jest.mock('../ai-agent-executor', () => ({ AIAgentExecutor: jest.fn() }));
jest.mock('@/lib/services/robot-instance/assistant-executor-legacy', () => ({ executeAssistant: jest.fn() }));
jest.mock('@/lib/services/billing/CreditService', () => ({ CreditService: { requireAssistantInferenceCredits: jest.fn() } }));
jest.mock('@/lib/services/robot-instance/assistant-logging', () => ({
  createAssistantOnStepHandler: jest.fn(), batchCreateResponseNodes: jest.fn(async () => ['response-1', 'response-2']),
}));
jest.mock('@/lib/services/robot-instance/assistant-streaming-logs', () => ({
  createStreamingLogCallbacks: jest.fn(), createThinkingStreamLogCallbacks: jest.fn(), createNodeStreamingCallbacks: jest.fn(),
}));
jest.mock('@/lib/services/robot-instance/vision-message-images', () => ({
  ...jest.requireActual('@/lib/services/robot-instance/vision-message-images'), hydrateMessageImages: jest.fn(async (messages: any[]) => messages),
}));
jest.mock('@/lib/services/robot-instance/InstanceContextManager', () => ({ InstanceContextManager: jest.fn() }));
jest.mock('@/lib/services/robot-instance/instance-context-budget', () => ({ measureInstanceContext: jest.fn() }));
jest.mock('@/lib/services/robot-instance/assistant-node-context', () => ({ prepareNodeExecutionContext: jest.fn() }));
jest.mock('@/lib/services/robot-instance/assistant-node-results', () => ({
  createNodeChunkWriter: () => ({ finish: async () => true, fail: async () => {}, onChunk: async () => {} }),
  finalNodeAssistantText: () => 'Done',
}));

const executionBoundary: AssistantExecutionBoundary = {
  beforeModel: async () => {}, onModelMessage: async () => {},
  executeTool: async (_call, execute) => execute(), afterTurn: async () => {},
};
const completed = { messages: [{ role: 'assistant', content: 'Done' }], text: 'Done', steps: [], usage: {} };
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network access'));
});
afterEach(() => jest.restoreAllMocks());

it.each([false, true])('forwards host boundary and output limit without replacing canonical onStep (fan-out=%s)', async fanOut => {
  const act = jest.fn().mockResolvedValue(completed);
  jest.mocked(AIAgentExecutor).mockImplementation(() => ({ act }) as any);
  const onStep = jest.fn();
  jest.mocked(createAssistantOnStepHandler).mockReturnValue(onStep);
  jest.mocked(prepareNodeExecutionContext).mockResolvedValue({ messages: [], systemPrompt: 'Host prompt',
    ...(fanOut ? { promptNode: { id: 'prompt' }, contextRefs: [] } : {}) } as any);
  await executeAssistantStep([], {}, { executionBoundary, maxOutputTokens: 2048,
    ...(fanOut ? { instance_node_id: 'prompt', expected_results_amount: 2 } : {}) });
  expect(act).toHaveBeenCalledTimes(fanOut ? 2 : 1);
  for (const [options] of act.mock.calls) {
    expect(options.executionBoundary).toBe(executionBoundary);
    expect(options.maxOutputTokens).toBe(2048);
    expect(options.onStep).toBe(onStep);
    expect(options.stream).toBe(false);
  }
  expect(jest.mocked(createAssistantOnStepHandler).mock.calls[0][8]).toMatchObject({ strict: true });
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('writes only settled logs and forbids automatic tool replay in a standalone plan step', async () => {
  const act = jest.fn().mockResolvedValue(completed);
  jest.mocked(AIAgentExecutor).mockImplementation(() => ({act}) as any);
  jest.mocked(prepareNodeExecutionContext).mockResolvedValue({messages:[],systemPrompt:'Current step'} as any);
  const onStep = jest.fn(); jest.mocked(createAssistantOnStepHandler).mockReturnValue(onStep);
  await executeAssistantStep([],{}, {standalonePlanStep:true, instance_id:'instance', plan_id:'plan', step_id:'step', site_id:randomUUID()});
  expect(act).toHaveBeenCalledTimes(1);
  expect(act.mock.calls[0][0]).toMatchObject({onStep,stream:false,preserveToolExecution:true,planContextView:true});
  expect(jest.mocked(createAssistantOnStepHandler).mock.calls[0][8]).toMatchObject({standalonePlanStep:true});
  expect(createStreamingLogCallbacks).not.toHaveBeenCalled();
  expect(createThinkingStreamLogCallbacks).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it.each([
  [{ plan_id: 'p', step_id: 's' }, true], // reusable workflow without standalonePlanStep
  [{ plan_id: 'p', step_id: 's', executionBoundary }, true], // orphan host
  [{ plan_id: 'p' }, false], [{ step_id: 's' }, false], [{ standalonePlanStep: true }, false],
  [{ plan_id: 'p', step_id: 's', instance_node_id: 'node' }, false],
  [{ plan_id: 'p', step_id: 's', ownerConnectorContext: true }, false],
  [{ plan_id: 'p', step_id: 's', executionBoundary: { ...executionBoundary, requirementRun: { session_id: 'a', run_id: 'b' } } }, false],
  [{ requirement_id: 'r' }, false],
  [{ requirement_id: 'r', executionBoundary: { ...executionBoundary, requirementRun: { session_id: 'a', run_id: 'b', requirement_id: 'other' } } }, false],
  [{ requirement_id: 'r', executionBoundary: { ...executionBoundary, requirementRun: { session_id: 'a', run_id: 'b', requirement_id: 'r' } } }, true],
] as const)('only enables a request view for scoped plan steps or owned requirement execution', async (options, enabled) => {
  const act = jest.fn().mockResolvedValue(completed);
  jest.mocked(AIAgentExecutor).mockImplementation(() => ({ act }) as any);
  jest.mocked(prepareNodeExecutionContext).mockResolvedValue({ messages: [], systemPrompt: 'rules' } as any);
  await executeAssistantStep([], {}, { instance_id: randomUUID(), site_id: randomUUID(), ...options });
  expect(Boolean(act.mock.calls[0][0].planContextView)).toBe(enabled);
});

it('does not hide a fatal boundary rejection behind partial fan-out success', async () => {
  const failure = new AssistantExecutionBoundaryError();
  const act = jest.fn().mockRejectedValueOnce(failure).mockResolvedValue(completed);
  jest.mocked(AIAgentExecutor).mockImplementation(() => ({ act }) as any);
  jest.mocked(prepareNodeExecutionContext).mockResolvedValue({ messages: [], systemPrompt: 'Host prompt',
    promptNode: { id: 'prompt' }, contextRefs: [] } as any);
  await expect(executeAssistantStep([], {}, { executionBoundary,
    instance_node_id: 'prompt', expected_results_amount: 2 })).rejects.toBe(failure);
});

it('routes linked Record evidence to inference without media downloads or shared step/stream/context hooks', async () => {
  const privateText = `Private row ${randomUUID()}`;
  const messages = [{role:'user',content:privateText}];
  const act = jest.fn().mockResolvedValue({...completed,text:privateText});
  jest.mocked(AIAgentExecutor).mockImplementation(() => ({act}) as any);
  jest.mocked(prepareNodeExecutionContext).mockResolvedValue({messages,systemPrompt:'Source rules'} as any);
  await executeAssistantStep(messages,{}, {ownerConnectorContext:true,privateAssetsHydrated:true,site_id:randomUUID(),instance_id:randomUUID()});
  expect(act).toHaveBeenCalledTimes(1);
  expect(act.mock.calls[0][0]).toMatchObject({messages,stream:false,onStep:undefined,onContextUsage:undefined,
    privateToolContext:true,preserveToolExecution:true});
  for (const hook of [hydrateMessageImages,createAssistantOnStepHandler,createStreamingLogCallbacks,createThinkingStreamLogCallbacks,globalThis.fetch]) {
    expect(hook).not.toHaveBeenCalled();
  }
  expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(privateText);
});

it('reports checkpoint evidence without reopening PDFs or giving the provider a remote image', async () => {
  const source = new URL('/saved.pdf', 'https://files.example.test');
  const ref = { version:1, page:1, index:0, sha256:'a'.repeat(64), args:{url:source.href} };
  const saved = [{ role:'user', content:[{type:'text',text:'Report what was saved.'},
    {type:'text',text:`[PDF image reference]: ${JSON.stringify(ref)}`}, {type:'image_url', image_url:{url:source.href}}] },
    {role:'assistant',tool_calls:[{id:'read-1',type:'function',function:{name:'read_document',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'read-1',content:'Confirmed extracted text'}];
  const before = structuredClone(saved);
  const act = jest.fn().mockResolvedValue(completed);
  jest.mocked(AIAgentExecutor).mockImplementation(() => ({act}) as any);
  jest.mocked(prepareNodeExecutionContext).mockResolvedValue({messages:saved,systemPrompt:'Report the available results'} as any);
  await executeAssistantStep(saved, {}, {checkpointMediaOnly:true, custom_tools:[], enforceSingleTurn:true});
  const [first, call, receipt] = act.mock.calls[0][0].messages;
  expect(first.content[0]).toEqual(saved[0].content![0]);
  expect(first.content.slice(1)).toEqual(Array(2).fill({type:'text',text:expect.stringContaining('unavailable')}));
  expect(call).toEqual(saved[1]); expect(receipt).toEqual(saved[2]);
  expect(JSON.stringify(first)).not.toContain(source.href);
  expect(saved).toEqual(before);
  expect(hydrateMessageImages).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});
