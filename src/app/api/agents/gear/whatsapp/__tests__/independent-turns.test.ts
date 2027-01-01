import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { RetryableError } from '@workflow/errors';
import { withToolInvocation } from '@/lib/services/tool-invocation';
import { beginTestTurn, recoveryDatabase, scope } from '@/lib/services/robot-instance/test-support/assistant-recovery-fixture';

type AsyncMock = (...args: any[]) => Promise<any>;
let db: ReturnType<typeof recoveryDatabase>;
let recovery: typeof import('@/lib/services/robot-instance/assistant-recovery');
let whatsapp: typeof import('../workflow').runGearAgentWorkflow;
let email: typeof import('../../email/workflow').runGearEmailWorkflow;
let continuation: typeof import('../../continuation-workflow').runGearContinuationWorkflow;
const model = jest.fn<AsyncMock>();
const effect = jest.fn<AsyncMock>();
const debit = jest.fn<AsyncMock>();
const search = jest.fn<AsyncMock>();
const whatsappSend = jest.fn<AsyncMock>();
const emailSend = jest.fn<AsyncMock>();
const getPlan = jest.fn<AsyncMock>();
const spawn = jest.fn<AsyncMock>();
const originalEnv = process.env;
let continuationArgs: Parameters<typeof continuation>;
jest.unstable_mockModule('workflow', () => ({
  getStepMetadata: () => ({ attempt: 1, stepId: 'gear-test-step' }),
  createHook: () => { throw new Error('Gear cannot start a Desktop hook'); },
  getWorkflowMetadata: () => { throw new Error('Unexpected Desktop step'); },
  RetryableError,
  sleep: async (until: Date) => {
    jest.spyOn(Date, 'now').mockReturnValue(until.getTime() + 1);
  },
}));
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: (table: string) => db.from(table) } }));
jest.unstable_mockModule('@/lib/services/robot-instance/assistant-executor', () => ({ executeAssistantStep: model }));
jest.unstable_mockModule('scrapybara/tools', () => ({ tool: jest.fn() }));
jest.unstable_mockModule('@/lib/services/billing/CreditService', () => ({ CreditService: {
  PRICING:{ WEB_SEARCH:0.1 }, validateCredits:async()=>true, deductCredits:debit } }));
jest.unstable_mockModule('@/lib/services/search/web-search',()=>({ getWebSearchConfig:jest.fn(), searchWeb:search }));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/utils', () => ({
  getInstanceAssistantTools: async () => [{ name: 'native_effect', execute: effect },
    (await import('@/app/api/agents/tools/webSearch/assistantProtocol')).webSearchTool(scope.siteId)],
}));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/cloud-context', () => ({
  resolveAssistantFileEnvironment: async () => ({ environment: 'workspace' }),
}));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/workspace-tools', () => ({ createAssistantWorkspaceTools: () => [] }));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/steps', () => ({
  bindDirectPromptAgentStep: jest.fn(),
  prepareAssistantContext: async (_instance: string, message: string) => ({
    instance: { status: 'running' }, initialMessage: message, customTools: [], imageAssets: [],
    expectedResultsAmount: 1, systemPrompt: 'Follow the user request', hasLinkedRequirement: false,
    executionOptions: { instance_id: scope.instanceId, site_id: scope.siteId, user_id: scope.userId,
      use_sdk_tools: false, provider: 'openrouter' },
  }),
}));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/plan-steps', () => ({
  getContinuedPlanStep: () => { throw new Error('Gear cannot adopt a standalone plan'); },
  getActiveInstancePlan: getPlan, getAssistantPlanOwnershipStep: jest.fn(),
  executePlanStep: jest.fn(), acquirePlanExecutionLockStep: jest.fn(), releasePlanExecutionLockStep: jest.fn(),
}));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/persist-and-fail-steps', () => ({
  persistUserMessageStep: jest.fn(), pauseUserMessageStep: jest.fn(), markAssistantFailedStep: jest.fn(),
  pauseAssistantForCreditsStep: jest.fn(),
  completeUserMessageStep: async (id: string, generation: number) => {
    await recovery.assertAssistantRecoveryActive({ ...scope, userMessageLogId: id, generation });
    db.tables.instance_logs.find(row => row.id === id)!.details.status = 'completed';
  },
}));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/assistant-respawn-steps', () => ({ spawnSilentContinueStep: spawn }));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/publish-node-binding', () => ({ resolvePublishNodeBinding: jest.fn() }));
jest.unstable_mockModule('@/lib/services/workflow-robot/execution-tracker', () => ({ instrumentWorkflowTools: (tools: unknown[]) => tools }));
jest.unstable_mockModule('@/lib/services/robot-instance/vision-message-images', () => ({
  hydrateMessageImages: async (messages: unknown[]) => messages, dehydrateMessageImages: (messages: unknown[]) => messages,
}));
jest.unstable_mockModule('@/lib/services/whatsapp/WhatsAppSendService', () => ({ authenticatedGearReply: Symbol('reply'), WhatsAppSendService: { sendMessage: whatsappSend } }));
jest.unstable_mockModule('@/lib/services/email/AgentMailSendService', () => ({ AgentMailSendService: { sendViaAgentMail: emailSend } }));
jest.unstable_mockModule('@/lib/services/channels/long-reply-audio', () => ({ tryPrepareLongReplyAudio: async () => null }));
jest.unstable_mockModule('@/lib/utils/whatsapp-formatter', () => ({ formatMarkdownForWhatsApp: (text: string) => text }));
jest.unstable_mockModule('../lobby-step', () => ({ processUnregisteredUserStep: jest.fn() }));
jest.unstable_mockModule('../tools', () => ({ createAccountTool: jest.fn(), verifyAccountTool: jest.fn() }));
jest.unstable_mockModule('@/app/api/agents/tools/instance_project/assistantProtocol', () => ({ instanceProjectTool: jest.fn() }));
jest.unstable_mockModule('@/lib/custom-automation/ai-agent-executor', () => ({ AIAgentExecutor: class {} }));

beforeAll(async () => {
  recovery = await import('@/lib/services/robot-instance/assistant-recovery');
  ({ runGearAgentWorkflow: whatsapp } = await import('../workflow'));
  ({ runGearEmailWorkflow: email } = await import('../../email/workflow'));
  ({ runGearContinuationWorkflow: continuation } = await import('../../continuation-workflow'));
});
const input = { ...scope, message: 'Perform the requested effect', userPhone: '+15555550100', userEmail: 'user@example.test' };
beforeEach(() => {
  jest.resetAllMocks();
  process.env = { NODE_ENV: 'test' };
  db = recoveryDatabase();
  db.action().details.gear_independent_turn = true;
  effect.mockResolvedValue({ success: true });
  whatsappSend.mockResolvedValue({ success: true });
  emailSend.mockResolvedValue({ success: true });
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
  for (const method of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, method).mockImplementation(() => {});
  spawn.mockImplementation(async claimedScope => {
    const { snapshot, resumeToken } = await recovery.claimAssistantRecovery(claimedScope);
    const e = snapshot.execution;
    continuationArgs = [[scope.instanceId, 'Continue', scope.siteId, scope.userId, e.customTools,
      e.useSdkTools, e.systemPrompt, e.agentType, e.userPhone, undefined, undefined, undefined, undefined,
      { userMessageLogId: claimedScope.userMessageLogId, resumeToken, silentContinue: true, executionMode: 'direct' }], snapshot.respawnCount];
    return true;
  });
});
afterEach(() => { process.env = originalEnv; jest.restoreAllMocks(); });

function addNewerAction() {
  db.tables.instance_logs.push({ ...db.action(), id: 'action-2', created_at: '2026-09-30T12:00:10Z',
    details: { status: 'running', gear_independent_turn: true } });
}
const answer = (messages: any[], text: string) => ({
  messages: [...messages, { role: 'assistant', content: text }], text, isDone: true, usage: {},
});

describe('real Gear workflows, turn guards and channel delivery (offline)', () => {
  it.each(['whatsapp','email'] as const)('A9: distinguish fresh %s decisions from replays of the same search ID', async channel => {
    const run = channel === 'email' ? email : whatsapp;
    debit.mockResolvedValue({success:true});
    search.mockResolvedValue({success:true,data:{answer:'Relevant evidence',results:[]}});
    const outcomes: any[] = [];
    for (let i = 0; i < 25; i++) model.mockImplementationOnce(async (messages, _instance, options) => {
      const id = `query-${i}`, args = {query: i % 2 ? ' Prices ' : 'Prices', thought_process:`Search ${i}`};
      const result = await withToolInvocation(id,()=>options.custom_tools.find((tool:any) => tool.name === 'webSearch').execute(args));
      const replay = await withToolInvocation(id,()=>options.custom_tools.find((tool:any) => tool.name === 'webSearch').execute(args));
      expect(replay).toMatchObject({executed:false,code:'TOOL_CALL_ALREADY_EXECUTED'});
      outcomes.push(result);
      return {isDone:false,text:'',messages:[...messages,
        {role:'assistant',tool_calls:[{id,type:'function',function:{name:'webSearch',arguments:JSON.stringify(args)}}]},
        {role:'tool',name:'webSearch',tool_call_id:id,content:JSON.stringify(result)}]};
    });
    model.mockImplementationOnce(async messages => answer(messages,'Finished once'));
    expect(await run(input)).toMatchObject({success:true,delivery_success:true});
    expect(debit).toHaveBeenCalledTimes(25);
    expect(search).toHaveBeenCalledTimes(25);
    expect(outcomes.every(o=>o.success===true)).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['whatsapp', 'email'] as const)('newer %s admission does not stop the first native effect or either reply', async channel => {
    const run = channel === 'email' ? email : whatsapp;
    const provider = channel === 'email' ? emailSend : whatsappSend;
    model.mockImplementationOnce(async (messages, _instance, options) => {
      addNewerAction();
      await options.custom_tools.find((tool: any) => tool.name === 'native_effect').execute({ task: 'first' });
      return answer(messages, 'First done');
    }).mockImplementationOnce(async messages => answer(messages, 'Second done'));
    expect(await run(input)).toMatchObject({ success: true, delivery_success: true });
    expect(await run({ ...input, userMessageLogId: 'action-2', message: 'Second task' })).toMatchObject({ success: true });
    expect(effect).toHaveBeenCalledTimes(1);
    expect(provider.mock.calls.map(call => call[0].message)).toEqual(['First done', 'Second done']);
    expect(db.tables.instance_logs.map(row => row.details.status)).toEqual(['completed', 'completed']);
    expect(db.snapshot().execution.executionMode).toBe('direct');
    expect(getPlan).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each(['whatsapp', 'email'] as const)('keeps healthy %s work on one action and delivers once beyond 20 windows', async channel => {
    const run = channel === 'email' ? email : whatsapp;
    const provider = channel === 'email' ? emailSend : whatsappSend;
    for (let i=0; i<25; i++) model.mockImplementationOnce(async messages => ({
      messages:[...messages,{role:'assistant',content:`Analysis ${i}`}],isDone:false,text:'',
    }));
    model.mockImplementationOnce(async messages => answer(messages,'Finished once'));
    expect(await run(input)).toMatchObject({success:true,delivery_success:true});
    expect(provider).toHaveBeenCalledTimes(1);
    expect(db.snapshot().respawnCount).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['whatsapp', 'email'] as const)('only the claimed continuation delivers a recovered %s result', async channel => {
    const run = channel === 'email' ? email : whatsapp;
    const provider = channel === 'email' ? emailSend : whatsappSend;
    // External recovery of an abandoned, already acknowledged checkpoint.
    await recovery.initializeAssistantRecovery(scope, { agentType:'gear', executionMode:'direct',
      userPhone:channel==='email'?input.userEmail:input.userPhone, customTools:[],useSdkTools:false });
    const owner = await beginTestTurn(recovery,db,[{role:'user',content:input.message}]);
    await recovery.checkpointAssistantRecovery(owner,{messages:[{role:'user',content:input.message},{role:'assistant',content:'Partial'}]});
    await spawn(scope);
    expect(provider).not.toHaveBeenCalled();
    addNewerAction();
    model.mockImplementationOnce(async messages => answer(messages, 'Recovered answer'));
    expect(await continuation(...continuationArgs)).toMatchObject({ success: true, delivery_success: true });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(db.snapshot().respawnCount).toBe(1);
    expect(await continuation(...continuationArgs)).toMatchObject({ success: false, delivery_success: false });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each(['whatsapp', 'email'] as const)('cancellation during the model still fences %s native effects and replies', async channel => {
    model.mockImplementationOnce(async (messages, _instance, options) => {
      db.action().details.status = 'cancelled';
      await options.custom_tools[0].execute({ task: 'must not run' });
      return answer(messages, 'Must not send');
    });
    expect(await (channel === 'email' ? email : whatsapp)(input)).toMatchObject({ success: false });
    expect(effect).not.toHaveBeenCalled();
    expect(whatsappSend).not.toHaveBeenCalled();
    expect(emailSend).not.toHaveBeenCalled();
  });

  it.each(['whatsapp', 'email'] as const)('a rejected %s delivery preserves execution success without retrying', async channel => {
    model.mockImplementationOnce(async messages => answer(messages, 'Done'));
    const provider = channel === 'email' ? emailSend : whatsappSend;
    provider.mockResolvedValue({ success: false });
    expect(await (channel === 'email' ? email : whatsapp)(input)).toMatchObject({ success: true, delivery_success: false });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(db.action().details.status).toBe('completed');
  });
});