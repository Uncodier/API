import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { APIError } from 'openai/error';
import type { AssistantContext } from '../types';
import { RecoveryError } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { attachRequirementAssistantHost } from '../requirement-host';

type AsyncMock = (...args: any[]) => Promise<any>;
const assertActive = jest.fn<AsyncMock>();
const resolveBinding = jest.fn<AsyncMock>();
const execute = jest.fn<AsyncMock>();
const toolExecute = jest.fn<AsyncMock>();
const getTools = jest.fn<AsyncMock>();
const observeTool = jest.fn<AsyncMock>();
const statusRead = jest.fn<AsyncMock>();
const releaseFailedTurn = jest.fn<AsyncMock>();
jest.unstable_mockModule('../conversation-recovery-tools', () => ({
  CONVERSATION_RECOVERY_INSTRUCTION: 'CONVERSATION-ONLY RECOVERY: do not execute the plan',
  getConversationRecoveryTools: () => [{ name: 'conversation_status', execute: statusRead }],
}));
jest.unstable_mockModule('@/lib/services/robot-instance/assistant-recovery', () => ({
  assertAssistantRecoveryActive: assertActive, runAssistantRecoveryTool: observeTool,
  releaseFailedAssistantTurn: releaseFailedTurn,
}));
jest.unstable_mockModule('../publish-node-binding', () => ({ resolvePublishNodeBinding: resolveBinding }));
jest.unstable_mockModule('@/lib/services/robot-instance/assistant-executor', () => ({ executeAssistantStep: execute }));
jest.unstable_mockModule('../utils', () => ({ getInstanceAssistantTools: getTools }));
jest.unstable_mockModule('@/lib/services/robot-instance/vision-message-images', () => ({
  hydrateMessageImages: async (messages: unknown[]) => messages, dehydrateMessageImages: (messages: unknown[]) => messages,
}));
jest.unstable_mockModule('@/lib/services/workflow-robot/execution-tracker', () => ({ instrumentWorkflowTools: (tools: unknown[]) => tools }));
let processAssistantTurn: typeof import('../assistant-turn').processAssistantTurn;
beforeAll(async () => { ({ processAssistantTurn } = await import('../assistant-turn')); });
const scope = { instanceId: 'instance', siteId: 'site', userId: 'user', userMessageLogId: 'log' };
const context: AssistantContext = {
  instance: {}, systemPrompt: 'Publish', customTools: [], imageAssets: [], initialMessage: 'Publish',
  hasLinkedRequirement: false, expectedResultsAmount: 1, instanceNodeId: 'node', recoveryScope: scope,
  nodeContinuation: { responseNodeIds: ['response'] },
  executionOptions: { instance_id: 'instance', site_id: 'site', user_id: 'user', use_sdk_tools: false, provider: 'azure' },
};
beforeEach(() => {
  jest.resetAllMocks(); assertActive.mockResolvedValue(undefined); toolExecute.mockResolvedValue('sent');
  observeTool.mockImplementation(async (_scope, _name, _args, executeTool) => executeTool());
  getTools.mockResolvedValue([{ name: 'tools', execute: toolExecute }]);
  resolveBinding.mockResolvedValue({ instruction: 'Bound', toolOverrides: {
    publish: { social_accounts: ['tiktok'], media_urls: ['https://example.com/original.mp4'], urls: [], assets: [] },
  } });
  execute.mockResolvedValue({ messages: [], text: 'Done', isDone: true });
  statusRead.mockResolvedValue({ success: true, read_only: true });
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
});
afterEach(() => { jest.restoreAllMocks(); });

describe('per-turn and per-tool recovery guards', () => {
  it('times a failed setup exactly once without logging its contents or invoking the executor', async () => {
    const log = jest.spyOn(console, 'info').mockImplementation(() => {});
    const error = new Error('private node lookup details');
    resolveBinding.mockRejectedValueOnce(error);
    await expect(processAssistantTurn(context, [{ role: 'user', content: 'private input' }])).rejects.toBe(error);
    expect(execute).not.toHaveBeenCalled();
    expect(releaseFailedTurn).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([['[AssistantTiming] turn', {
      setupMs: expect.any(Number), executorMs: 0, outcome: 'setup_error',
    }]]);
  });

  it.each([
    ['after_tool', { messages: [{ role: 'tool', content: 'private result' }], isDone: false, text: '' }],
    ['output_limit', { steps: [{ finishReason: 'length' }], isDone: false, text: 'private partial' }],
    ['completed', { isDone: true, text: 'private answer' }],
  ] as const)('logs numeric turn timings and the bounded %s outcome only', async (outcome, result) => {
    const log = jest.spyOn(console, 'info').mockImplementation(() => {});
    execute.mockResolvedValue(result);
    await processAssistantTurn(context, [{ role: 'user', content: 'private input' }]);
    expect(log).toHaveBeenCalledWith('[AssistantTiming] turn', {
      setupMs: expect.any(Number), executorMs: expect.any(Number), outcome,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  });
  it.each(['inactive', 'missing', 'context_changed', 'in_flight', 'limit', 'conflict', 'invalid_state'] as const)(
    'carries recovery interruption %s as sanitized data rather than a durable exception', async code => {
      execute.mockRejectedValue(new RecoveryError(code));
      const result = await processAssistantTurn(context, [{ role: 'user', content: 'Publish' }]);
      expect(JSON.parse(JSON.stringify(result))).toEqual({
        recoveryUnavailable: true, recoveryCode: code, isDone: false, text: '',
      });
      expect(releaseFailedTurn).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves recovery exceptions without a trusted scope or inside a requirement host', async () => {
    const error = new RecoveryError('conflict');
    execute.mockRejectedValue(error);
    await expect(processAssistantTurn({ ...context, recoveryScope: undefined }, [])).rejects.toBe(error);
    const hostedContext = { ...context };
    attachRequirementAssistantHost(hostedContext, {
      assertActive: async () => { throw error; }, tools: [], boundary: {} as any, refreshContext: async () => '',
    });
    await expect(processAssistantTurn(hostedContext, [])).rejects.toBe(error);
    expect(releaseFailedTurn).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('carries a settled transient error as recoverable data only after a safe release', async () => {
    execute.mockRejectedValue(new APIError(503, undefined, 'Provider unavailable', undefined));
    releaseFailedTurn.mockResolvedValueOnce('released');
    expect(await processAssistantTurn(context, [{ role: 'user', content: 'Publish' }])).toMatchObject({ recoverableFailure: true });
    expect(releaseFailedTurn).toHaveBeenCalledWith(scope, expect.any(Number));
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([{ catalogUserSession: true as const }, { connectorIdHint: 'selected' }])('never releases a connector-capable turn %j', async admission => {
    const error = new APIError(429, undefined, 'Provider busy', undefined);
    execute.mockRejectedValue(error);
    await expect(processAssistantTurn({ ...context, ...admission }, [])).rejects.toBe(error);
    expect(releaseFailedTurn).not.toHaveBeenCalled();
  });

  it('fails closed when transient failure has uncertain effects', async () => {
    const error = new APIError(503, undefined, 'Provider unavailable', undefined);
    execute.mockRejectedValue(error);
    releaseFailedTurn.mockRejectedValue(new Error('in_flight'));
    await expect(processAssistantTurn(context, [])).rejects.toBe(error);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    { generationId: 'synthetic-generation' }, { usage: { cost: 0.01 } },
    { error: { metadata: { generation_id: 'synthetic-generation' } } },
    { inferenceAccepted: true }, { cause: { usage: { cost: 0.01 } } },
  ])('never releases a transient error with acceptance evidence %j', async evidence => {
    const error = Object.assign(new APIError(503, undefined, 'Provider error', undefined), evidence);
    execute.mockRejectedValue(error);
    await expect(processAssistantTurn(context, [])).rejects.toBe(error);
    expect(releaseFailedTurn).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('does not release application errors or failures without durable recovery', async () => {
    const error = new Error('Invalid arguments');
    execute.mockRejectedValue(error);
    await expect(processAssistantTurn(context, [])).rejects.toBe(error);
    execute.mockRejectedValue(Object.assign(error, { status: 503 }));
    await expect(processAssistantTurn(context, [])).rejects.toBe(error);
    await expect(processAssistantTurn({ ...context, recoveryScope: undefined }, [])).rejects.toBe(error);
    expect(releaseFailedTurn).not.toHaveBeenCalled();
  });
  it('forwards authoritative content binding and same response-node continuation', async () => {
    await processAssistantTurn(context, []);
    const options = execute.mock.calls[0][2];
    expect(options.instance_node_id).toBe('node');
    expect(options.node_continuation).toEqual({ responseNodeIds: ['response'] });
    expect(options.tool_overrides.publish).toMatchObject({ social_accounts: ['tiktok'], media_urls: ['https://example.com/original.mp4'] });
    await options.custom_tools[0].execute({ action: 'call', name: 'social_media_accounts' });
    expect(assertActive).toHaveBeenCalledTimes(2);
    expect(toolExecute).toHaveBeenCalledTimes(1);
    expect(observeTool).toHaveBeenCalledWith(scope, 'tools', { action: 'call', name: 'social_media_accounts' }, expect.any(Function));
  });
  it('blocks before the model when the original action or context changed', async () => {
    assertActive.mockRejectedValue(new Error('cancelled'));
    await expect(processAssistantTurn(context, [])).rejects.toThrow('cancelled');
    expect(execute).not.toHaveBeenCalled();
  });
  it('blocks effects when cancellation happens while the model is responding', async () => {
    await processAssistantTurn(context, []);
    assertActive.mockRejectedValue(new Error('cancelled'));
    await expect(execute.mock.calls[0][2].custom_tools[0].execute({ action: 'call' })).rejects.toThrow('cancelled');
    expect(toolExecute).not.toHaveBeenCalled();
  });
  it('does not run a node when its Content binding is missing', async () => {
    resolveBinding.mockRejectedValue(new Error('Missing Content input'));
    await expect(processAssistantTurn(context, [])).rejects.toThrow('Missing Content');
    expect(execute).not.toHaveBeenCalled();
  });
  it('replaces hallucinated images and additional social destinations at tool execution', async () => {
    await processAssistantTurn(context, []);
    await execute.mock.calls[0][2].custom_tools[0].execute({ action: 'call', name: 'publish', args: JSON.stringify({
      text: 'Caption', media_urls: ['https://example.com/reference.jpg'], social_accounts: ['instagram', 'tiktok'],
    }) });
    const args = JSON.parse(toolExecute.mock.calls[0][0].args);
    expect(args.media_urls).toEqual(['https://example.com/original.mp4']);
    expect(args.social_accounts).toEqual(['tiktok']);
    expect(args.text).toBe('Caption');
  });
  it('does not allow a blog-only node to add a social destination', async () => {
    resolveBinding.mockResolvedValue({ instruction: 'Blog only', toolOverrides: { publish: {} } });
    await processAssistantTurn(context, []);
    await execute.mock.calls[0][2].custom_tools[0].execute({ action: 'call', name: 'publish', args: JSON.stringify({
      title: 'Blog', type: 'blog_post', social_accounts: ['instagram'], tiktok: { postMode: 'DIRECT_POST' },
    }) });
    const args = JSON.parse(toolExecute.mock.calls[0][0].args);
    expect(args).not.toHaveProperty('social_accounts');
    expect(args).not.toHaveProperty('tiktok');
    expect(args.type).toBe('blog_post');
  });
  it.each(['sendEmail', 'sendWhatsApp', 'placeVoiceCall', 'whatsappTemplate', 'integration_api_request'])('blocks alternative outbound tool %s before router effects', async name => {
    await processAssistantTurn(context, []);
    await expect(execute.mock.calls[0][2].custom_tools[0].execute({ action: 'call', name, args: '{}' })).rejects.toThrow(/alternative mutation/);
    expect(toolExecute).not.toHaveBeenCalled();
  });
  it('blocks Instagram DM and bulk delivery when no audience route is saved', async () => {
    resolveBinding.mockResolvedValue({ instruction: 'Blog', toolOverrides: { publish: {}, sendBulkMessages: {} } });
    await processAssistantTurn(context, []);
    const routed = execute.mock.calls[0][2].custom_tools[0];
    await expect(routed.execute({ action: 'call', name: 'publish', args: JSON.stringify({ instagram_dm: { conversation_id: 'foreign' } }) })).rejects.toThrow(/not a saved/);
    await expect(routed.execute({ action: 'call', name: 'sendBulkMessages', args: JSON.stringify({ channel: 'email' }) })).rejects.toThrow(/No saved audience/);
    expect(toolExecute).not.toHaveBeenCalled();
  });
  it('disables replay of an effectful durable step', () => {
    expect(processAssistantTurn.maxRetries).toBe(0);
  });
  it('never rebuilds the effectful router or custom tools for a conversation-only continuation', async () => {
    await processAssistantTurn({ ...context, instanceNodeId: undefined, conversationRecoveryOnly: true,
      customTools: [{ name: 'update_repo', execute: toolExecute }],
      executionOptions: { ...context.executionOptions, plan_id: 'plan', step_id: 'step' } }, []);
    expect(getTools).not.toHaveBeenCalled();
    expect(resolveBinding).not.toHaveBeenCalled();
    const options = execute.mock.calls[0][2];
    expect(options.custom_tools.map((tool: any) => tool.name)).toEqual(['conversation_status']);
    expect(options.system_prompt).toContain('CONVERSATION-ONLY RECOVERY');
    expect(options).not.toHaveProperty('plan_id');
    expect(options).not.toHaveProperty('step_id');
    await options.custom_tools[0].execute({ action: 'status' });
    expect(statusRead).toHaveBeenCalledTimes(1);
    expect(toolExecute).not.toHaveBeenCalled();
    assertActive.mockRejectedValue(new Error('cancelled'));
    await expect(options.custom_tools[0].execute({ action: 'status' })).rejects.toThrow('cancelled');
    expect(statusRead).toHaveBeenCalledTimes(1);
  });
});