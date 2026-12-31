import { workflowDependencies } from './helpers/workflow-dependencies';
import { describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import { buildAssistantUserContent } from '@/lib/services/robot-instance/assistant-image-content';
import { userMessageWithHostScreen } from '../host-screen';
import { isInsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { interruptedPauseMessage } from '../interrupted-pause-policy';

type AsyncMock = (...args: any[]) => Promise<any>;
function setup() {
  const transcript = [{ role: 'user', content: 'Publish the connected video' }];
  const execution = { customTools: [], useSdkTools: false, systemPrompt: 'Node prompt',
    instanceNodeId: 'node', expectedResultsAmount: 1, contextString: '{"publish_destinations":["tiktok"]}',
    toolOverrides: { publish: { social_accounts: ['tiktok'] } } };
  const context: any = { instance: { status: 'paused' }, initialMessage: transcript[0].content,
    instanceNodeId: 'node', imageAssets: [], expectedResultsAmount: 1, executionOptions: {}, hasLinkedRequirement: false };
  const processAssistantTurn = jest.fn<AsyncMock>();
  const prepareRecoveryStep = jest.fn<AsyncMock>().mockResolvedValue({ ok: true });
  const beginRecoveryStep = jest.fn<typeof import('../assistant-recovery-steps').beginRecoveryStep>().mockResolvedValue('saved');
  const guardRecoveryStep = jest.fn<AsyncMock>().mockResolvedValue(true);
  const checkpointRecoveryStep = jest.fn<typeof import('../assistant-recovery-steps').checkpointRecoveryStep>().mockResolvedValue('saved');
  const recoverSettledTurnStep = jest.fn<AsyncMock>().mockResolvedValue({ status: 'ready', evidenceOnly: true,
    messages: transcript, interruptionContext: 'Interrupted: check existing evidence' });
  const interruptedPause = jest.fn<AsyncMock>().mockResolvedValue('paused');
  const spawnSilentContinueStep = jest.fn<AsyncMock>().mockResolvedValue(true);
  const sleep = jest.fn<AsyncMock>().mockResolvedValue(undefined);
  const completeUserMessageStep = jest.fn<AsyncMock>();
  const pauseUserMessageStep = jest.fn<AsyncMock>();
  const markAssistantFailedStep = jest.fn<AsyncMock>();
  const getActiveInstancePlan = jest.fn<AsyncMock>().mockResolvedValue(null);
  const executePlanStep = jest.fn<AsyncMock>();
  const prepareAssistantContext = jest.fn<AsyncMock>().mockResolvedValue(context);
  const bindDirectPromptAgentStep = jest.fn<AsyncMock>().mockResolvedValue(false);
  const result = (messages: any[], text = '', isDone = false) => ({
    messages, text, isDone, continuation: { responseNodeIds: ['response'] }, steps: [], usage: {}, output: null,
  });
  const registration = jest.fn<AsyncMock>().mockResolvedValue(null);
  const publishDesktop = jest.fn<AsyncMock>().mockResolvedValue({deadline:Date.now()+1000,operation:'op'});
  const collectDesktop = jest.fn<AsyncMock>().mockResolvedValue({receipt:{status:'ok',output:'private excerpt'},next:'next'});
  const workflow = loadRuntimeModule<typeof import('../workflow')>('src/app/api/robots/instance/assistant/workflow.ts', {
    './desktop/steps': {publishDesktop,collectDesktop},
    ...workflowDependencies({ prepareAssistantContext, bindDirectPromptAgentStep }),
    './host-screen': { userMessageWithHostScreen },
    workflow: { sleep, createHook:()=>({token:randomUUID(),getConflict:registration,dispose:jest.fn()}) },
    './interrupted-pause-step': { pauseInterruptedAssistantStep: interruptedPause },
    './interrupted-pause-policy': { interruptedPauseMessage },
    '@/lib/services/billing/credit-exhaustion-message': { isInsufficientCreditsError },
    '@/lib/services/robot-instance/assistant-image-content': { buildAssistantUserContent },
    './interactive-assistant-turn': { processInteractiveAssistantTurn: processAssistantTurn },
    './plan-steps': { getActiveInstancePlan, executePlanStep },
    './persist-and-fail-steps': { completeUserMessageStep, pauseUserMessageStep, markAssistantFailedStep,
      persistUserMessageStep: async () => ({ id: 'user-log' }) },
    '@/lib/services/robot-instance/assistant-respawn-policy': {
      isIncompleteTurn: (r: any) => !r.isDone || !r.text?.trim(), SILENT_CONTINUE_PROMPT: 'silent continue',
    },
    './assistant-respawn-steps': { spawnSilentContinueStep },
    './assistant-recovery-steps': { prepareRecoveryStep, beginRecoveryStep, guardRecoveryStep, checkpointRecoveryStep, recoverSettledTurnStep },
  });
  const run = (options: any = { userMessageLogId: 'user-log' }) => workflow.runAssistantWorkflow(
    'instance', 'Publish the connected video', 'site', 'user', execution.customTools, false,
    execution.systemPrompt, undefined, undefined, context.instanceNodeId, 1,
    execution.contextString, execution.toolOverrides, options,
  );
  return { run, context, execution, transcript, processAssistantTurn, prepareRecoveryStep, beginRecoveryStep, guardRecoveryStep,
    registration,publishDesktop,collectDesktop,
    checkpointRecoveryStep, spawnSilentContinueStep, completeUserMessageStep, pauseUserMessageStep,
    markAssistantFailedStep, prepareAssistantContext, bindDirectPromptAgentStep, getActiveInstancePlan, executePlanStep, result, sleep, recoverSettledTurnStep, interruptedPause };
}

describe('node execution continuation workflow', () => {
  it.each(['receipt','conflict','unknown'])('Desktop %s never replays the first model call or sends private data to shared recovery',async scenario=>{
    const h=setup(); h.context.instanceNodeId=undefined;
    h.beginRecoveryStep.mockResolvedValueOnce({status:'begun',turnId:randomUUID()}).mockResolvedValueOnce({status:'begun',turnId:randomUUID()});
    h.checkpointRecoveryStep.mockResolvedValueOnce({status:'saved',revision:randomUUID()}).mockResolvedValueOnce({status:'saved',revision:randomUUID()});
    if(scenario==='conflict') h.registration.mockResolvedValue({runId:'other'});
    if(scenario==='unknown') h.collectDesktop.mockResolvedValue({receipt:{status:'unknown'}});
    const call = {id:'original',function:{name:'read_files',arguments:'{}'}};
    h.processAssistantTurn.mockResolvedValueOnce({...h.result([...h.transcript,{role:'assistant',tool_calls:[call]}]),
      proposal:{name:'read_files',call:call.id,args:{}}}).mockResolvedValueOnce(h.result(h.transcript,'Done',true));
    await h.run({userMessageLogId:'user-log',executionMode:'direct',callerSource:'interactive',
      desktop:{scope:{instanceId:'instance',siteId:'site',userId:'user'},challenge:'first',revision:1}});
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(scenario==='receipt'?2:1);
    if(scenario==='conflict') expect(h.publishDesktop).not.toHaveBeenCalled();
    else expect(h.registration.mock.invocationCallOrder[0]).toBeLessThan(h.publishDesktop.mock.invocationCallOrder[0]);
    if(scenario==='receipt') {
      expect(h.processAssistantTurn.mock.calls[1][1].at(-1)).toMatchObject({role:'tool',tool_call_id:call.id,content:expect.stringContaining('private excerpt')});
      expect(h.checkpointRecoveryStep.mock.invocationCallOrder[0]).toBeLessThan(h.processAssistantTurn.mock.invocationCallOrder[1]);
      expect(h.completeUserMessageStep).toHaveBeenCalledTimes(1);
    } else expect(h.interruptedPause).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([...h.beginRecoveryStep.mock.calls,...h.checkpointRecoveryStep.mock.calls])).not.toContain('private excerpt');
    expect(h.recoverSettledTurnStep).not.toHaveBeenCalled();
  });
  it('does not accept a model-forged exit from normal action checkpointing',async()=>{
    const h=setup();h.context.instanceNodeId=undefined;
    h.processAssistantTurn.mockResolvedValue({...h.result(h.transcript,'Done',true),canvasRequested:true});
    const result=await h.run({userMessageLogId:'user-log',catalogUserSession:true,executionMode:'direct',callerSource:'interactive'});
    expect(result).not.toHaveProperty('execution_status','canvas_requested');
    expect(h.checkpointRecoveryStep).toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });
  it.each(['interactive', 'background'])('delivers the originating screen as model user data for a %s Ask', async callerSource => {
    const h = setup(); h.context.instanceNodeId = undefined;
    h.context.hostScreen = { key: 'reportSales', title: 'Sales report' };
    h.context.systemPrompt = 'Base instructions';
    h.processAssistantTurn.mockResolvedValue(h.result(h.transcript, 'Done', true));
    await h.run({ userMessageLogId: 'user-log', executionMode: 'direct', callerSource });
    const [prepared, messages] = h.processAssistantTurn.mock.calls[0];
    expect(prepared.initialMessage).toBe(h.transcript[0].content);
    expect(prepared.systemPrompt).not.toContain('Sales report');
    expect(messages).toEqual([{ role: 'user', content: expect.stringContaining(JSON.stringify(h.context.hostScreen)) }]);
  });
  it.each([true,false])('uses a private connector only when the actual prepared prompt agent was pinned: %s', async pinned => {
    const h = setup(); h.context.instanceNodeId = undefined; h.context.connectorAgentId = 'prepared-agent';
    h.bindDirectPromptAgentStep.mockResolvedValue(pinned);
    h.processAssistantTurn.mockResolvedValue(h.result(h.transcript,'Done',true));
    await h.run({userMessageLogId:'user-log',catalogUserSession:true,executionMode:'direct',callerSource:'interactive'});
    expect(h.bindDirectPromptAgentStep).toHaveBeenCalledWith({instanceId:'instance',siteId:'site',userId:'user',userMessageLogId:'user-log'},'prepared-agent');
    expect(h.processAssistantTurn.mock.calls[0][0].catalogUserSession).toBe(pinned ? true : undefined);
  });
  it.each(['selected', 'unselected', 'malformed'])('prompts an admitted Ask turn to preserve origin and account (%s)', async selection => {
    const h = setup(); h.context.instanceNodeId = undefined; h.context.connectorAgentId = 'prepared-agent';
    h.context.systemPrompt = 'Base instructions';
    const id = randomUUID(), marker = `Account name ${randomUUID()}`;
    h.bindDirectPromptAgentStep.mockResolvedValue(true);
    h.processAssistantTurn.mockResolvedValue(h.result(h.transcript,'Done',true));
    await h.run({userMessageLogId:'user-log',catalogUserSession:true,executionMode:'direct',callerSource:'interactive',
      connectorIdHint:selection === 'selected' ? id : selection === 'malformed' ? marker : undefined});
    const prompt = h.processAssistantTurn.mock.calls[0][0].systemPrompt;
    expect(prompt).toContain('tool_origin="provider"'); expect(prompt).not.toContain('makinari_report');
    expect(prompt).not.toContain('MAKINARI_METRICS'); expect(prompt).toContain('ask which account');
    expect(prompt).toMatch(/never substitute a native tool/i); expect(prompt).not.toContain(marker);
    expect(prompt).toContain('Use the data in the tool result, not the receipt');
    expect(prompt).toContain('not necessarily the whole dataset');
    expect(prompt).toContain('do not save a private record by default');
    expect(prompt).toContain('save_record: true');
    expect(prompt).toContain('request aggregates rather than individual rows');
    expect(prompt).toContain('Saving does not affect which data you receive');
    expect(prompt).toContain('Answer with the actual figures returned');
    expect(prompt).toContain('Do not ask the user to paste output');
    if (selection === 'selected') expect(prompt).toContain(`connector_id is ${id}`);
    else expect(prompt).not.toContain(id);
  });
  it('a recovered conversation cannot inherit private connector execution with a newly prepared agent', async () => {
    const h = setup(); h.context.instanceNodeId = undefined;
    h.prepareRecoveryStep.mockResolvedValue({ ok:true, snapshot:{ messages:h.transcript, respawnCount:1,
      execution:{ customTools:[],useSdkTools:false,executionMode:'direct',callerSource:'interactive',catalogUserSession:true } } });
    h.processAssistantTurn.mockResolvedValue(h.result(h.transcript, 'Resumed safely', true));
    await h.run({userMessageLogId:'user-log',resumeToken:'resume'});
    expect(h.processAssistantTurn).toHaveBeenCalled();
    expect(h.processAssistantTurn.mock.calls[0][0].catalogUserSession).toBeUndefined();
    expect(h.bindDirectPromptAgentStep).not.toHaveBeenCalled();
  });

  it('retains an interrupted recovery checkpoint without failing the action or replaying its tools', async () => {
    const h = setup();
    h.processAssistantTurn.mockResolvedValue({
      recoveryUnavailable: true, recoveryCode: 'conflict', isDone: false, text: '',
    });
    expect(await h.run()).toMatchObject({ success: false, execution_status: 'unconfirmed' });
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
    expect(h.checkpointRecoveryStep).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.pauseUserMessageStep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.executePlanStep).not.toHaveBeenCalled();
  });

  it('continues in the same admitted interactive run with the saved tool reply and original actor', async () => {
    const h = setup();
    h.context.instanceNodeId = undefined; h.context.connectorAgentId = 'bound-agent';
    h.bindDirectPromptAgentStep.mockResolvedValue(true);
    const receipt = {role:'tool',tool_call_id:'call-1',content:'{"post_id":"accepted"}'};
    h.recoverSettledTurnStep.mockResolvedValue({status:'ready', messages:[...h.transcript,receipt], interruptionContext:'Continue with saved evidence', evidenceOnly:false});
    h.processAssistantTurn.mockResolvedValueOnce({ interrupted: true }).mockImplementationOnce(async (context, messages) => {
      expect(context).toMatchObject({ settledRecovery:'context', catalogUserSession:true, connectorAgentId:'bound-agent',
        recoveryScope: {userMessageLogId:'user-log', userId:'user'} });
      expect(context.systemPrompt).toContain('Continue with saved evidence');
      expect(messages.at(-1)).toEqual(receipt);
      return h.result(messages,'Published.',true);
    });
    expect(await h.run({userMessageLogId:'user-log',catalogUserSession:true,callerSource:'interactive',executionMode:'direct'})).toMatchObject({assistant_response:'Published.'});
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(2);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
    expect(h.checkpointRecoveryStep).toHaveBeenCalledTimes(1);
    expect(h.completeUserMessageStep).toHaveBeenCalledWith('user-log',0);
  });

  it('delivers a preflight explanation as a completed conversation, not a successful operation or a pause', async () => {
    const h = setup(); h.context.instanceNodeId = undefined; h.context.connectorAgentId = 'bound-agent';
    h.bindDirectPromptAgentStep.mockResolvedValue(true);
    const text = 'El lote no se guardó.';
    h.processAssistantTurn.mockResolvedValue({ messages: [{ role: 'assistant', content: text }], text,
      isDone: true, executionStatus: 'conversation_completed', resumable: false });
    expect(await h.run({ userMessageLogId: 'user-log', catalogUserSession: true, callerSource: 'interactive', executionMode: 'direct' }))
      .toMatchObject({ assistant_response: text, execution_status: 'conversation_completed', managed_work_resumed: false });
    expect(h.completeUserMessageStep).toHaveBeenCalledWith('user-log', 0);
    expect(h.interruptedPause).not.toHaveBeenCalled();
    expect(h.getActiveInstancePlan).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('pauses when private source access is revoked, without a downgraded continuation', async () => {
    const h = setup();
    h.processAssistantTurn.mockResolvedValue({ recoveryUnavailable:true,recoveryCode:'private_context_unavailable' });
    expect(await h.run({ userMessageLogId: 'user-log', catalogUserSession: true })).toMatchObject({ success: false, code:'ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE' });
    expect(h.sleep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('retains the last tool receipt and revokes the initial fallback on the next turn', async () => {
    const h = setup(); h.context.instanceNodeId = undefined; h.context.connectorAgentId = 'bound-agent';
    h.bindDirectPromptAgentStep.mockResolvedValue(true);
    const checkpoint = [...h.transcript, { role:'assistant', tool_calls:[{id:'save',function:{name:'write'}}] },
      { role: 'tool', tool_call_id:'save', content: 'Saved revision 2' }];
    h.processAssistantTurn.mockImplementationOnce(async ctx => {
      expect(ctx.initialPrivatePreflight).toBe(true);
      return h.result(checkpoint);
    }).mockImplementationOnce(async (ctx, messages) => {
      expect(ctx.initialPrivatePreflight).toBeUndefined();
      expect(messages).toEqual(checkpoint);
      return { recoveryUnavailable: true, recoveryCode: 'private_context_unavailable' };
    });
    expect(await h.run({ userMessageLogId: 'user-log', catalogUserSession: true, callerSource: 'interactive', executionMode: 'direct' }))
      .toMatchObject({ execution_status: 'paused', code: 'ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE' });
    expect(h.checkpointRecoveryStep).toHaveBeenCalledTimes(1);
    expect(h.checkpointRecoveryStep.mock.calls[0][1]).toEqual(checkpoint);
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('pauses with a specific reason, not failed, when the contextual attempt is spent', async () => {
    const h = setup();
    h.processAssistantTurn.mockResolvedValue({ interrupted: true });
    h.recoverSettledTurnStep.mockResolvedValueOnce({status:'ready', messages:h.transcript, interruptionContext:'saved', evidenceOnly:true}).mockResolvedValueOnce({status:'paused'});
    expect(await h.run()).toMatchObject({ execution_status: 'paused', reason:'recovery_exhausted' });
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(2);
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
  });

  it('does not mark an ambiguously admitted continuation failed', async () => {
    const h = setup();
    h.processAssistantTurn.mockResolvedValue({ interrupted: true });
    h.recoverSettledTurnStep.mockResolvedValue({status:'unconfirmed'});
    expect(await h.run()).toMatchObject({ execution_status: 'unconfirmed' });
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
  });

  it('waits durably for Retry-After before requesting a continuation', async () => {
    const h = setup();
    const deadline = Date.now() + 3600000;
    h.processAssistantTurn.mockResolvedValueOnce({ interrupted: true, retryNotBefore: deadline }).mockImplementationOnce(async (_context, messages) => {
      expect(h.sleep).toHaveBeenCalledTimes(1);
      return h.result(messages, 'Result reported.', true);
    });
    expect(await h.run()).toMatchObject({ execution_status: 'paused', code:'ASSISTANT_EVIDENCE_DELIVERED' });
    expect(h.sleep.mock.calls[0][0].getTime()).toBe(deadline);
  });

  it('does not continue after cancellation during the provider wait', async () => {
    const h = setup();
    h.processAssistantTurn.mockResolvedValue({ interrupted: true, retryNotBefore: Date.now() + 1000 });
    h.beginRecoveryStep.mockResolvedValueOnce('saved').mockResolvedValueOnce('superseded');
    expect(await h.run()).toMatchObject({ execution_status: 'superseded' });
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('a lost step reply can report evidence, but cannot replay a node writer or start a plan', async () => {
    const h = setup();
    h.processAssistantTurn.mockRejectedValueOnce(new Error('FatalError: step//internal/private/assistant-turn'))
      .mockImplementationOnce(async (context,messages) => {
        expect(context.settledRecovery).toBe('evidence_only');
        return h.result(messages,'The publication has not been confirmed.',true);
      });
    const result = await h.run();
    expect(result).toMatchObject({ execution_status: 'paused', assistant_response:'The publication has not been confirmed.' });
    expect(h.getActiveInstancePlan).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('step//internal');
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });
  it('continues after a publish receipt with the same transcript and response node, without replaying the send', async () => {
    const h = setup();
    let sends = 0;
    const receipt = { role: 'tool', tool_call_id: 'publish-call', content: '{"post_id":"already-sent"}' };
    h.processAssistantTurn.mockImplementation(async (context, messages) => {
      if (sends === 0) {
        sends++;
        expect(context.nodeContinuation).toBeUndefined();
        return h.result([...messages, {role:'assistant',tool_calls:[{id:'publish-call',function:{name:'publish'}}]},receipt]);
      }
      expect(context.nodeContinuation).toEqual({ responseNodeIds: ['response'] });
      expect(messages[messages.length - 1]).toEqual(receipt);
      return h.result([...messages, { role: 'assistant', content: 'Accepted, pending delivery' }], 'Accepted, pending delivery', true);
    });
    const response = await h.run();
    expect(response.assistant_response).toBe('Accepted, pending delivery');
    expect(sends).toBe(1);
    expect(h.checkpointRecoveryStep).toHaveBeenCalledTimes(2);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).toHaveBeenCalledWith('user-log', 0);
  });

  it('restores Brain before preparing history and running the resumed turn', async () => {
    const h = setup();
    h.context.instanceNodeId = undefined;
    h.prepareRecoveryStep.mockResolvedValue({ ok: true, snapshot: { execution: {
      customTools: [], useSdkTools: false, executionMode: 'direct', modelProfile: 'instance-assistant', reasoningEffort: 'astra-max',
    }, messages: h.transcript, respawnCount: 1 } });
    h.processAssistantTurn.mockResolvedValue(h.result(h.transcript, 'Done', true));
    await h.run({ silentContinue: true, userMessageLogId: 'user-log', resumeToken: 'token', reasoningEffort: 'low' });
    expect(h.prepareAssistantContext.mock.calls[0][20]).toMatchObject({ reasoningEffort: 'astra-max' });
    expect(h.processAssistantTurn.mock.calls[0][0].executionOptions.reasoningEffort).toBe('astra-max');
  });

  it('restores the original node, overrides, response ID and messages from a claimed checkpoint', async () => {
    const h = setup();
    const messages = [...h.transcript, { role: 'tool', content: 'Receipt from previous chunk' }];
    h.prepareRecoveryStep.mockResolvedValue({ ok: true, snapshot: { execution: { ...h.execution,
      instanceNodeId: 'original-node', toolOverrides: { publish: { social_accounts: ['tt-only'] } } },
    messages, continuation: { responseNodeIds: ['original-response'] }, respawnCount: 1 } });
    h.processAssistantTurn.mockImplementation(async (context, input) => {
      expect(input).toEqual(messages);
      expect(context.recoveryScope.generation).toBe(1);
      expect(context.nodeContinuation.responseNodeIds).toEqual(['original-response']);
      return h.result(input, 'Done', true);
    });
    await h.run({ silentContinue: true, userMessageLogId: 'user-log', resumeToken: 'token' });
    expect(h.prepareAssistantContext.mock.calls[0][9]).toBe('original-node');
    expect(h.prepareAssistantContext.mock.calls[0][12]).toEqual({ publish: { social_accounts: ['tt-only'] } });
  });

  it.each([{ silentContinue: true }, { silentContinue: true, userMessageLogId: 'user-log' }])(
    'refuses legacy unbound continuations: %j', async (options) => {
      const h = setup();
      expect((await h.run(options)).success).toBe(false);
      expect(h.processAssistantTurn).not.toHaveBeenCalled();
      expect(h.prepareAssistantContext).not.toHaveBeenCalled();
    },
  );

  it('does not execute when checkpoint or original node is missing/changed', async () => {
    const h = setup(); h.prepareRecoveryStep.mockResolvedValue({ ok: false });
    expect((await h.run()).success).toBe(false);
    expect(h.processAssistantTurn).not.toHaveBeenCalled();
  });

  it('stops before the next model chunk when a user cancels, supersedes or changes the node', async () => {
    const h = setup(); h.beginRecoveryStep.mockResolvedValueOnce('saved').mockResolvedValue('superseded');
    const revision=randomUUID();
    h.checkpointRecoveryStep.mockResolvedValue({status:'saved',revision});
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result([...messages, {role:'assistant',content:'Verified'}]));
    expect(await h.run()).toMatchObject({ success: false, execution_status: 'superseded' });
    expect(h.beginRecoveryStep.mock.calls[1].slice(2)).toEqual(['turn',revision]);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
  });

  it('never retries a tool-effect chunk whose checkpoint failed', async () => {
    const h = setup(); h.checkpointRecoveryStep.mockResolvedValue('unconfirmed');
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result([...messages,
      {role:'assistant',tool_calls:[{id:'send',function:{name:'publish'}}]},
      {role:'tool',tool_call_id:'send',content:'Accepted'}]));
    await expect(h.run()).rejects.toThrow(/checkpoint could not be confirmed/i);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('continues confirmed node work across 40 boundaries without consuming a recovery claim', async () => {
    const h = setup();
    for (let i=0;i<40;i++) h.processAssistantTurn.mockImplementationOnce(async (_,messages) => h.result([...messages,
      {role:'assistant',tool_calls:[{id:`read${i}`,function:{name:'read'}}]},
      {role:'tool',tool_call_id:`read${i}`,content:`Page ${i}`} ]));
    h.processAssistantTurn.mockImplementationOnce(async (_,messages) => h.result(messages,'Delivered',true));
    expect((await h.run()).assistant_response).toBe('Delivered');
    expect(h.checkpointRecoveryStep).toHaveBeenCalledTimes(41);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).toHaveBeenCalledTimes(1);
  });

  it('pauses honestly on a recycled transcript instead of buying another identical call', async () => {
    const h = setup(); h.spawnSilentContinueStep.mockResolvedValue(false);
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages));
    const result = await h.run();
    expect(result).toMatchObject({ success: false, execution_status: 'exhausted' });
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.pauseUserMessageStep).toHaveBeenCalledWith('user-log', 0);
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
  });

  it('rejects changed earlier evidence and dangling tool calls instead of admitting another paid step',async()=>{
    for (const changed of [false,true]) {
      const h=setup();
      h.processAssistantTurn.mockImplementationOnce(async (_,messages)=>h.result([...messages,{role:'assistant',content:'Earlier receipt'}]))
        .mockImplementationOnce(async (_,messages)=>h.result(changed
          ? [...messages.slice(0,-1),{role:'assistant',content:'replacement'},{role:'assistant',content:'new'}]
          : [...messages,{role:'assistant',tool_calls:[{id:'missing',function:{name:'send'}}]}]));
      expect(await h.run()).toMatchObject({success:false,execution_status:'exhausted'});
      expect(h.processAssistantTurn).toHaveBeenCalledTimes(2);
      expect(h.checkpointRecoveryStep).toHaveBeenCalledTimes(1);
      expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    }
  });

  it('never replays a partially completed multi-output fan-out', async () => {
    const h = setup(); h.processAssistantTurn.mockImplementation(async (_context, messages) => ({
      ...h.result(messages), executionStatus: 'exhausted', resumable: false,
    }));
    expect((await h.run()).execution_status).toBe('exhausted');
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('delivers uncertain last-tool context to the model without adding invented tool replies', async () => {
    const h = setup();
    h.prepareRecoveryStep.mockResolvedValue({ ok: true, snapshot: {
      execution: h.execution, respawnCount: 1, messages: h.transcript,
      continuation: { responseNodeIds: ['response'] }, interruptionContext: 'Interrupted: inspect last content update before repeating it',
    } });
    h.processAssistantTurn.mockImplementation(async (context, messages) => {
      expect(context.systemPrompt).toContain('inspect last content update');
      expect(messages).toEqual(h.transcript);
      return h.result(messages, 'Continued from current state', true);
    });
    await h.run({ silentContinue: true, userMessageLogId: 'user-log', resumeToken: 'token' });
    expect(h.completeUserMessageStep).toHaveBeenCalledWith('user-log', 1);
  });

  it('does not let a late abandoned worker failure mark the continuation failed', async () => {
    const h = setup();
    h.processAssistantTurn.mockRejectedValue(new Error('late provider error'));
    h.guardRecoveryStep.mockResolvedValue(false);
    expect((await h.run()).success).toBe(false);
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
  });

  it.each(['node', 'direct', 'harness'])('cancellation after a terminal checkpoint prevents %s plan lookup and completion', async mode => {
    const h = setup();
    if (mode !== 'node') h.context.instanceNodeId = undefined;
    h.processAssistantTurn.mockResolvedValue(h.result(h.transcript, 'Done', true));
    h.guardRecoveryStep.mockResolvedValue(false);
    expect(await h.run({ userMessageLogId: 'user-log', ...(mode !== 'node' ? { executionMode: mode } : {}) }))
      .toMatchObject({ execution_status: 'unconfirmed' });
    expect(h.checkpointRecoveryStep).toHaveBeenCalledTimes(1);
    expect(h.getActiveInstancePlan).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
  });

  it('uses only one guard between a direct terminal checkpoint and completion', async () => {
    const h = setup();
    h.context.instanceNodeId = undefined;
    h.processAssistantTurn.mockResolvedValue(h.result(h.transcript, 'Done', true));
    await h.run({ userMessageLogId: 'user-log', executionMode: 'direct' });
    expect(h.beginRecoveryStep).toHaveBeenCalledTimes(1);
    expect(h.guardRecoveryStep).toHaveBeenCalledTimes(1); // finalize
    expect(h.getActiveInstancePlan).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).toHaveBeenCalledWith('user-log', 0);
  });

  it('finishes a conversation without dispatching the linked plan even when context linkage is missing', async () => {
    const h = setup();
    const { instanceNodeId: _node, ...conversationExecution } = h.execution;
    h.context.instanceNodeId = undefined;
    h.context.hasLinkedRequirement = false;
    h.getActiveInstancePlan.mockResolvedValue({ id: 'pending-plan', steps: [{ status: 'pending' }] });
    h.prepareRecoveryStep.mockResolvedValue({ ok: true, snapshot: {
      execution: conversationExecution, respawnCount: 1, messages: h.transcript, conversationOnly: true,
    } });
    h.processAssistantTurn.mockImplementation(async (context, messages) => {
      expect(context.conversationRecoveryOnly).toBe(true);
      return { messages, text: 'The requirement remains blocked by platform review.', isDone: true, usage: {} };
    });
    const result = await h.run({ silentContinue: true, userMessageLogId: 'user-log', resumeToken: 'token' });
    expect(result).toMatchObject({ execution_status: 'conversation_completed', managed_work_resumed: false });
    expect(h.completeUserMessageStep).toHaveBeenCalledWith('user-log', 1);
    expect(h.getActiveInstancePlan).not.toHaveBeenCalled();
    expect(h.executePlanStep).not.toHaveBeenCalled();
    expect(h.pauseUserMessageStep).not.toHaveBeenCalled();
  });
});