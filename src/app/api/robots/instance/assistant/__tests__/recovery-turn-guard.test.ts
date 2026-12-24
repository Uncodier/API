import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import { APIConnectionTimeoutError, APIError, APIUserAbortError } from 'openai/error';
import { RetryableError } from '@workflow/errors';
import { ConnectorError } from '@/lib/connectors/types';
import { CustomerRoutingError, getCustomerOperationKey } from '@/lib/services/ai/customer-routing';
import { markAcceptedInferenceFailure } from '@/lib/services/ai/provider-retry-policy';
import { OpenRouterError } from '@/lib/integrations/openrouter/types';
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
const permitRetry = jest.fn<AsyncMock>();
const consumeRetry = jest.fn<AsyncMock>();
const loadOwnerFollowup = jest.fn<AsyncMock>();
const checkOwnerDelivery = jest.fn<AsyncMock>();
const metadata = jest.fn<() => { attempt: number; stepId: string }>();
jest.unstable_mockModule('workflow', () => ({ getStepMetadata: metadata, RetryableError }));
jest.unstable_mockModule('../cloud-context', () => ({ resolveAssistantFileEnvironment: async () => ({ environment: 'workspace' }) }));
jest.unstable_mockModule('@/lib/services/robot-instance/owner-connector-answer', () => ({
  loadOwnerConnectorFollowup: loadOwnerFollowup, ownerConnectorAnswerAvailable: checkOwnerDelivery,
  privateContextUnavailable: () => { throw new RecoveryError('private_context_unavailable'); },
}));
jest.unstable_mockModule('../conversation-recovery-tools', () => ({
  CONVERSATION_RECOVERY_INSTRUCTION: 'CONVERSATION-ONLY RECOVERY: do not execute the plan',
  getConversationRecoveryTools: () => [{ name: 'conversation_status', execute: statusRead }],
}));
jest.unstable_mockModule('@/lib/services/robot-instance/assistant-recovery', () => ({
  claimAssistantTurnDispatch: jest.fn(),
  assertAssistantRecoveryActive: assertActive, runAssistantRecoveryTool: observeTool,
  releaseFailedAssistantTurn: releaseFailedTurn,
  permitAssistantStepRetry: permitRetry, consumeAssistantStepRetry: consumeRetry,
}));
jest.unstable_mockModule('../publish-node-binding', () => ({ resolvePublishNodeBinding: resolveBinding }));
jest.unstable_mockModule('@/lib/services/robot-instance/assistant-executor', () => ({ executeAssistantStep: execute }));
jest.unstable_mockModule('../utils', () => ({ getInstanceAssistantTools: getTools }));
jest.unstable_mockModule('@/lib/services/robot-instance/vision-message-images', () => ({
  hydrateMessageImages: async (messages: unknown[]) => messages, dehydrateMessageImages: (messages: unknown[]) => messages,
}));
jest.unstable_mockModule('@/lib/services/workflow-robot/execution-tracker', () => ({ instrumentWorkflowTools: (tools: unknown[]) => tools }));
let processAssistantTurn: typeof import('../assistant-turn').processAssistantTurn;
let interactiveTurn: typeof import('../interactive-assistant-turn').processInteractiveAssistantTurn;
beforeAll(async () => {
  ({ processAssistantTurn } = await import('../assistant-turn'));
  ({ processInteractiveAssistantTurn: interactiveTurn } = await import('../interactive-assistant-turn'));
});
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
  metadata.mockReturnValue({ attempt: 1, stepId: 'step_turn' });
  loadOwnerFollowup.mockResolvedValue(undefined);
  checkOwnerDelivery.mockResolvedValue(true);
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

describe('native interactive step retry', () => {
  const ask: AssistantContext = {
    ...context, instanceNodeId: undefined, nodeContinuation: undefined, callerSource: 'interactive', executionMode: 'direct',
    catalogUserSession: true, initialPrivatePreflight: true, connectorIdHint: 'selected', connectorAgentId: 'agent',
    instance: { user_id: scope.userId }, customTools: [{ name: 'list_files' }],
  };
  const messages = [{ role: 'user', content: 'Check my calendar' }];
  const empty = { isDone: false, text: '' };
  const interrupt = { interrupted: true, ...empty };
  const stop = (recoveryCode: string) => ({ recoveryUnavailable: true, recoveryCode, ...empty });

  it('uses a real SDK retry error only after proof, consumes it before re-entry and preserves original Ask admission', async () => {
    expect(interactiveTurn.maxRetries).toBe(8);
    expect(processAssistantTurn.maxRetries).toBe(0);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-09T12:00:00Z'));
    const deadline = Date.now() + 90_000;
    const marker = randomBytes(24).toString('hex');
    execute.mockRejectedValueOnce(new APIError(429, undefined, marker, { 'retry-after': '90' }));
    permitRetry.mockResolvedValue(true);
    const retry = await interactiveTurn(ask, messages).catch((e: unknown) => e);
    expect(retry).toBeInstanceOf(RetryableError);
    expect((retry as RetryableError).retryAfter.getTime()).toBe(deadline);
    expect(String(retry)).not.toContain(marker);
    expect(permitRetry).toHaveBeenCalledWith(scope, 'step_turn', deadline, { startedAt: Date.now(), attempt: 1 });
    expect(execute).toHaveBeenCalledTimes(1);

    now.mockReturnValue(deadline);
    metadata.mockReturnValue({ attempt: 2, stepId: 'step_turn' });
    consumeRetry.mockResolvedValueOnce('consumed');
    await expect(interactiveTurn(ask, messages)).resolves.toMatchObject({ isDone: true, text: 'Done' });
    expect(consumeRetry).toHaveBeenCalledWith(scope, 'step_turn', 1);
    expect(consumeRetry.mock.invocationCallOrder[0]).toBeLessThan(getTools.mock.invocationCallOrder[1]);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(loadOwnerFollowup.mock.calls).toEqual([[scope], [scope]]);
    expect(checkOwnerDelivery).toHaveBeenCalledTimes(2);
    for (const turn of getTools.mock.calls) {
      expect(turn).toEqual(expect.arrayContaining(['assistant', 'agent', 'selected']));
    }
    expect(getTools.mock.calls[1].slice(-7)).toEqual(getTools.mock.calls[0].slice(-7));
    expect(releaseFailedTurn).not.toHaveBeenCalled();
  });

  it('never re-enters after a crash, expired ownership, unconfirmed write, or consumed permit', async () => {
    metadata.mockReturnValue({ stepId: 'step_turn', attempt: 2 });
    consumeRetry.mockResolvedValueOnce('unavailable').mockRejectedValueOnce(new RecoveryError('inactive'))
      .mockRejectedValueOnce(new RecoveryError('storage_unavailable'));
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop('in_flight'));
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop('inactive'));
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop('in_flight'));
    expect(execute).not.toHaveBeenCalled();
    expect(getTools).not.toHaveBeenCalled();
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it('does not reuse the rejected customer dispatch receipt for either authorized recovery', async () => {
    const dispatchKeys = new Set<string>();
    execute.mockImplementation(async () => {
      const key = getCustomerOperationKey();
      if (!key || dispatchKeys.has(key)) throw Object.assign(new Error('Existing dispatch'), { name:'OpenRouterBillingError' });
      dispatchKeys.add(key);
      if (dispatchKeys.size < 3) throw new CustomerRoutingError('CUSTOMER_PROVIDER_TRANSIENT_REJECTED', Date.now() + 1000);
      return { messages, isDone:true, text:'Recovered' };
    });
    permitRetry.mockResolvedValueOnce(true);
    await expect(interactiveTurn(ask, messages)).rejects.toBeInstanceOf(RetryableError);
    metadata.mockReturnValue({ attempt:2, stepId:'step_turn' });
    consumeRetry.mockResolvedValueOnce('consumed');
    await expect(interactiveTurn(ask, messages)).resolves.toMatchObject({ interrupted:true });
    // A redelivery that lost the permit must not mint a fourth dispatch.
    consumeRetry.mockResolvedValueOnce('unavailable');
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop('in_flight'));
    metadata.mockReturnValue({ attempt:1, stepId:'contextual_step' });
    await expect(interactiveTurn({ ...ask, settledRecovery:'context' }, messages)).resolves.toMatchObject({ text:'Recovered' });
    expect(dispatchKeys.size).toBe(3);
  });

  it('preserves cancellation even after a valid permit was consumed', async () => {
    metadata.mockReturnValue({ stepId: 'step_turn', attempt: 2 });
    consumeRetry.mockResolvedValueOnce('consumed');
    assertActive.mockRejectedValue(new RecoveryError('inactive'));
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop('inactive'));
    expect(execute).not.toHaveBeenCalled();
  });

  it('cannot mint private access on redelivery or continue without the original private authorization', async () => {
    metadata.mockReturnValue({ stepId: 'step_turn', attempt: 2 });
    consumeRetry.mockResolvedValue('consumed');
    loadOwnerFollowup.mockRejectedValue(new RecoveryError('private_context_unavailable'));
    // A verified step retry is NOT a credential. A context originally lacking
    // catalog access still builds only its originally admitted tool set.
    await expect(interactiveTurn({ ...ask, catalogUserSession: undefined }, messages)).resolves.toMatchObject({ isDone: true });
    expect(loadOwnerFollowup).not.toHaveBeenCalled();
    expect(checkOwnerDelivery).not.toHaveBeenCalled();
    // Plan authoring restrictions are independent of private connector/HR admission.
    expect(getTools.mock.calls[0].slice(17, 20)).toEqual([undefined, undefined, undefined]);
    expect(getTools.mock.calls[0][20]?.planControl).toBeUndefined();
    // The consumed permit still grants no private access: only a detached
    // explanation can run, with neither the router nor the original transcript.
    await expect(interactiveTurn(ask, messages)).resolves.toMatchObject({ isDone: true, text: 'Done', resumable: false });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1][2]).toMatchObject({ custom_tools: [], checkpointMediaOnly: true, use_sdk_tools: false });
    expect(getTools).toHaveBeenCalledTimes(1);
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it('reports a private inference interruption as projected evidence, never raw data or an SDK retry', async () => {
    const privateText = randomBytes(24).toString('hex');
    loadOwnerFollowup.mockResolvedValue({ answer: privateText, tool_context: [], source_id: 'prior', connector_ids: ['selected'] });
    execute.mockRejectedValue(new APIError(429, undefined, privateText, { 'retry-after': '60' }));
    const result = await interactiveTurn({ ...ask, interactiveRecovery: true }, messages);
    expect(result).toEqual({ ...interrupt, evidenceOnly: true, retryNotBefore: expect.any(Number) });
    expect(JSON.stringify(result)).not.toContain(privateText);
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it('never turns a failed preflight explanation into a retry of the original task', async () => {
    loadOwnerFollowup.mockRejectedValue(new RecoveryError('private_context_unavailable'));
    execute.mockRejectedValue(new APIError(503, undefined, 'Provider busy', undefined));
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop('provider_unavailable'));
    expect(getTools).not.toHaveBeenCalled();
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it('retries only the detached explanation, with a fresh receipt per permit and no second private lookup', async () => {
    const askWithRecovery = { ...ask, interactiveRecovery: true as const };
    const keys = new Set<string>();
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-09T12:00:00Z'));
    const startedAt = Date.now();
    loadOwnerFollowup.mockRejectedValueOnce(new RecoveryError('private_context_unavailable'));
    execute.mockImplementation(async () => {
      keys.add(getCustomerOperationKey()!);
      if (execute.mock.calls.length < 3) throw new APIError(503, undefined, 'Provider busy', undefined);
      return { isDone: true, text: 'Limited answer' };
    });
    permitRetry.mockResolvedValue(true);
    for (const [index, delay] of [5000, 15000].entries()) {
      await expect(interactiveTurn(askWithRecovery, messages)).rejects.toBeInstanceOf(RetryableError);
      const provider = { startedAt, attempt: index + 1, explanationOnly: true };
      expect(permitRetry).toHaveBeenLastCalledWith(scope, 'step_turn', startedAt + delay, provider);
      metadata.mockReturnValue({ attempt: index + 2, stepId: 'step_turn' });
      consumeRetry.mockResolvedValueOnce({ provider });
      now.mockReturnValue(startedAt + delay);
    }
    await expect(interactiveTurn(askWithRecovery, messages)).resolves.toMatchObject({ text: 'Limited answer', isDone: true });
    expect(keys.size).toBe(3);
    expect(loadOwnerFollowup).toHaveBeenCalledTimes(1);
    expect(getTools).not.toHaveBeenCalled();
    for (const [input, , options] of execute.mock.calls) {
      expect(input).toEqual([{ role: 'user', content: ask.initialMessage }]);
      expect(options).toMatchObject({ custom_tools: [], use_sdk_tools: false, checkpointMediaOnly: true });
    }
  });

  it('evidence-only inference never rebuilds a private router, plan executor or node writer', async () => {
    const original = [...messages, { role:'user', content:[{ type:'image_url', image_url:{url:'https://files.example.test/chart.png'} }] }];
    const report = await interactiveTurn({ ...ask, interactiveRecovery:true, settledRecovery:'evidence_only',
      instanceNodeId:'original-node', expectedResultsAmount:3, nodeContinuation:{responseNodeIds:['original-response']},
      executionOptions:{...ask.executionOptions, plan_id:'plan', step_id:'step'} }, original);
    expect(report.messages).toEqual([...original, {role:'assistant',content:'Done'}]);
    const options = execute.mock.calls[0][2];
    expect(execute).toHaveBeenCalledTimes(1);
    expect(options).toMatchObject({ custom_tools:[], use_sdk_tools:false, expected_results_amount:1, enforceSingleTurn:true, checkpointMediaOnly:true });
    for (const key of ['instance_node_id','node_continuation','plan_id','step_id','tool_overrides']) expect(options).not.toHaveProperty(key);
    expect(getTools).not.toHaveBeenCalled();
    expect(resolveBinding).not.toHaveBeenCalled();
    expect(loadOwnerFollowup).not.toHaveBeenCalled();
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it('does not assume attempt 1 without valid SDK metadata or a scope', async () => {
    metadata.mockImplementationOnce(() => { throw new Error('No SDK step context'); });
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop('in_flight'));
    metadata.mockReturnValueOnce({ attempt: 0, stepId: 'step_turn' });
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop('in_flight'));
    await expect(interactiveTurn({ ...ask, recoveryScope: undefined }, messages)).resolves.toEqual(stop('missing'));
    expect(execute).not.toHaveBeenCalled();
  });

  it('carries the second admission failure and its fresh deadline instead of throwing again', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-09T12:00:00Z'));
    const deadline = Date.now() + 60_000;
    metadata.mockReturnValue({ stepId: 'step_turn', attempt: 2 });
    consumeRetry.mockResolvedValue('consumed');
    execute.mockRejectedValue(new CustomerRoutingError('CUSTOMER_PROVIDER_TRANSIENT_REJECTED', deadline));
    await expect(interactiveTurn(ask, messages)).resolves.toEqual({ ...interrupt, retryNotBefore: deadline });
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it('does not turn a rejected replay permit into a retry or an ambiguous permit write into a settled turn', async () => {
    execute.mockRejectedValue(new APIError(503, undefined, 'Unavailable', undefined));
    permitRetry.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('lost write response'));
    await expect(interactiveTurn(ask, messages)).resolves.toEqual({ ...interrupt, retryNotBefore: expect.any(Number) });
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop('in_flight'));
    expect(releaseFailedTurn).not.toHaveBeenCalled();
  });

  it.each([
    new Error('Operational failure'), new APIConnectionTimeoutError({}),
    Object.assign(new APIError(503, undefined, undefined, undefined), { usage: { cost: .01 } }),
    Object.assign(new APIError(503, undefined, undefined, undefined), { cause: { generation_id: 'generation' } }),
    Object.assign(new APIError(503, undefined, undefined, undefined), { cause: { code: 'ECONNRESET' } }),
    Object.assign(new Error('Not a provider rejection'), { status: 503 }),
  ])('routes an operational or possibly accepted failure to contextual recovery, not SDK replay', async error => {
    execute.mockRejectedValue(error);
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(interrupt);
    expect(permitRetry).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('honors Retry-After even when hidden acceptance evidence forbids P1', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-09T12:00:00Z'));
    const deadline = Date.now() + 3_600_000;
    const error = new APIError(503, undefined, undefined, { 'retry-after': new Date(deadline).toUTCString() });
    markAcceptedInferenceFailure(error);
    execute.mockRejectedValue(error);
    await expect(interactiveTurn(ask, messages)).resolves.toEqual({ ...interrupt, retryNotBefore: deadline });
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it('honors a temporary OpenRouter reservation with an explicit provider delay', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-09T12:00:00Z'));
    execute.mockRejectedValue(new APIError(402, { metadata: { limit_source: 'openrouter_in_flight_budget' } }, undefined, { 'retry-after': '45' }));
    permitRetry.mockResolvedValueOnce(true);
    await expect(interactiveTurn(ask, messages)).rejects.toBeInstanceOf(RetryableError);
    expect(permitRetry).toHaveBeenCalledWith(scope, 'step_turn', Date.now() + 45000, { startedAt: Date.now(), attempt: 1 });
  });

  it.each([
    [new APIError(402, undefined, undefined, { 'retry-after': '60' }), 'provider_unavailable'],
    [Object.assign(new APIError(503, undefined, undefined, undefined), { cause: new APIError(402, undefined, undefined, undefined) }), 'provider_unavailable'],
    [new APIError(402, { metadata: { limit_source: 'openrouter_in_flight_budget' } }, undefined, undefined), 'provider_unavailable'],
    [new APIError(402, { metadata: { limit_source: 'openrouter_in_flight_budget' }, usage: { cost: 1 } }, undefined, { 'retry-after': '60' }), 'provider_unavailable'],
    [new RecoveryError('private_context_unavailable'), 'private_context_unavailable'],
    [new ConnectorError('ACCESS_CHANGED', 'Authorization changed', 403), 'private_context_unavailable'],
    [new RecoveryError('storage_unavailable'), 'storage_unavailable'],
    [new APIUserAbortError(), 'inactive'],
    [new CustomerRoutingError('CUSTOMER_FUNDING_REQUIRED'), 'provider_unavailable'],
    [new OpenRouterError('connection_revoked', 'Changed credential'), 'provider_unavailable'],
    [Object.assign(new Error(), { cause: Object.assign(new Error(), { name: 'OpenRouterBillingError' }) }), 'provider_unavailable'],
    [new APIError(403, undefined, undefined, undefined), 'provider_unavailable'],
    [new APIError(429, undefined, undefined, { 'retry-after': '-1' }), 'provider_unavailable'],
    [new APIError(503, undefined, undefined, { 'retry-after': '86401' }), 'provider_unavailable'],
  ] as const)('keeps a known business stop out of both retry paths', async (error, code) => {
    execute.mockRejectedValue(error);
    await expect(interactiveTurn(ask, messages)).resolves.toEqual(stop(code));
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it('preserves a settled credit stop as a credit stop', async () => {
    execute.mockRejectedValue(Object.assign(new Error('Shortage'), { name: 'InsufficientCreditsError' }));
    await expect(interactiveTurn(ask, messages)).resolves.toMatchObject({ creditExhausted: true, isDone: false });
    expect(permitRetry).not.toHaveBeenCalled();
  });

  it.each([{ instanceNodeId: 'node' }, { expectedResultsAmount: 2 }, { settledRecovery: 'context' } as const])(
    'never opens replay for node writes, multi-output or an active contextual recovery', async options => {
      execute.mockRejectedValue(new APIError(503, undefined, undefined, undefined));
      await expect(interactiveTurn({ ...ask, ...options }, messages)).resolves.toEqual({ ...interrupt, retryNotBefore: expect.any(Number) });
      expect(permitRetry).not.toHaveBeenCalled();
    },
  );
});