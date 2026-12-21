import { jest } from '@jest/globals';
import { harness, clone } from './helpers/plan-exhaustion-runtime';

describe('interactive plan checkpoints and safe continuation', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('direct requests finish without looking up or executing an existing pending plan', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Review delivered'));
    const response = await h.run({ executionMode: 'direct', modelProfile: 'instance-assistant' }, 'Review the existing work');
    expect(response.assistant_response).toBe('Review delivered');
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.prepareAssistantContext.mock.calls[0][16]).toBe('direct');
    expect(h.prepareAssistantContext.mock.calls[0][19]).toBe('instance-assistant');
    expect(h.prepareRecoveryStep.mock.calls[0][1]).toMatchObject({ executionMode: 'direct', modelProfile: 'instance-assistant' });
    expect(h.maybeSingle).not.toHaveBeenCalled();
    expect(h.redis.set).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).toHaveBeenCalled();
  });

  it('explicit harness intent retains the existing standalone plan executor', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(async (context, messages) => {
      return context.executionOptions.step_id ? h.reportTurn(context, messages, { status: 'completed', summary: 'Step delivered' })
        : h.result(messages, true, 'Plan ready');
    });
    const response = await h.run({ executionMode: 'harness' });
    expect(response).toMatchObject({ plan_id: 'plan' });
    expect(h.persisted.steps.every((step: any) => step.status === 'completed')).toBe(true);
    expect(h.redis.set).toHaveBeenCalled();
  });

  it('hands off only the cursor and pinned route on completion of a long direct Ask', async () => {
    const h = harness();
    const routing = { payer: 'platform' as const, siteId: 'site' };
    h.context.executionRouting = routing;
    h.context.executionOptions.ai_model = 'test-model';
    h.context.pendingCompaction = { cursorLogId: null };
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, '2/3, paused'));
    const response = await h.run({ executionMode: 'direct', callerSource: 'interactive', executionRouting: routing,
      userMessageLogId: 'original-action' }, 'Cual es el estado del flujo?');
    expect(h.prepareAssistantContext.mock.calls[0][20]).toEqual({ scope: {
      instanceId: 'instance', siteId: 'site', userId: 'user', userMessageLogId: 'original-action',
    } });
    expect(response.assistant_response).toBe('2/3, paused');
    expect(h.completeUserMessageStep.mock.calls).toEqual([['original-action', 0, undefined, {
      instanceId: 'instance', userId: 'user', cursorLogId: null, routing, model: 'test-model', provider: 'openai',
    }]]);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('keeps an essential question pending and does not execute later steps', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(async (context, messages) => {
      const resultTool = context.customTools.find((tool: any) => tool.name === 'plan_result');
      if (resultTool) await resultTool.execute({ status: 'needs_input', question: 'Which account should receive the report?' });
      return h.result(messages, true, 'Which account should receive the report?');
    });
    const response = await h.run({ executionMode: 'harness' });
    expect(response).toMatchObject({ execution_status: 'needs_input', plan_step_id: 'step-1' });
    expect(h.persisted.steps[0]).toMatchObject({ status: 'in_progress', completed_at: null,
      result: { assistant_execution: { state: 'exhausted', awaitingInput: true, resultContractVersion: 2 } } });
    expect(h.persisted.steps[1].status).toBe('pending');
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(2);
    expect(h.completeUserMessageStep).toHaveBeenCalledTimes(1);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();

    let followUpSeen = false;
    h.processAssistantTurn.mockImplementation(async (context, messages) => {
      const resultTool = context.customTools.find((tool: any) => tool.name === 'plan_result');
      if (resultTool) {
        followUpSeen ||= messages.some((message: any) => String(message.content).includes('Use the finance account'));
        await resultTool.execute({ status: 'completed', summary: 'Requested result delivered.' });
      }
      return h.result(messages, true, 'Requested result delivered.');
    });
    h.context.initialMessage = 'Use the finance account';
    await h.run({ executionMode: 'harness' }, 'Use the finance account');
    expect(followUpSeen).toBe(true);
    expect(h.persisted.steps.every((step: any) => step.status === 'completed')).toBe(true);
  });

  it('does not complete an explicit step from question-shaped or other prose alone', async () => {
    const h = harness();
    h.processAssistantTurn.mockResolvedValueOnce(h.result([], true, 'Starting the plan'))
      .mockImplementationOnce(async (_ctx, messages) => h.result(messages, true, 'Which destination?'))
      .mockImplementationOnce((ctx, messages) => h.reportTurn(ctx, messages, { status: 'needs_input', question: 'Which region?' }));
    const response = await h.run({ executionMode: 'harness' });
    expect(response).toMatchObject({ success: false, execution_status: 'needs_input', plan_step_id: 'step-1', assistant_response: 'Which region?' });
    expect(h.processAssistantTurn.mock.calls.map(([ctx]) => ctx.executionOptions.step_id)).toEqual([undefined, 'step-1', 'step-1']);
    expect(h.persisted.steps.map((step: any) => step.status)).toEqual(['in_progress', 'pending']);
  });

  it('a resumed direct snapshot cannot be upgraded to plan execution by request options', async () => {
    const h = harness();
    h.prepareRecoveryStep.mockResolvedValue({ ok: true, snapshot: {
      execution: { customTools: [], useSdkTools: false, executionMode: 'direct', modelProfile: 'instance-assistant' },
      messages: [{ role: 'user', content: 'Original review' }], respawnCount: 1,
    } });
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Review completed'));
    const response = await h.run({ executionMode: 'harness', silentContinue: true, userMessageLogId: 'user-log', resumeToken: 'resume' });
    expect(response.assistant_response).toBe('Review completed');
    expect(h.prepareAssistantContext.mock.calls[0][19]).toBe('instance-assistant');
    expect(h.prepareAssistantContext.mock.calls[0][16]).toBe('direct');
    expect(h.maybeSingle).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
  });

  it('settles the owned action with a free credit notice and reset date without restarting', async () => {
    const h = harness();
    h.processAssistantTurn.mockRejectedValue(Object.assign(new Error('Not enough credits'), { name: 'InsufficientCreditsError' }));
    const response = await h.run();
    expect(response).toMatchObject({ success: false, execution_status: 'paused',
      code: 'INSUFFICIENT_CREDITS', next_credit_reset_at: '2026-11-01T00:00:00.000Z',
      message: 'Tus créditos se han agotado.' });
    expect(response).not.toHaveProperty('assistant_response');
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.pauseAssistantForCreditsStep).toHaveBeenCalledWith('instance', 'site', 'user', 'user-log', 0);
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('does not fail or complete an interactive plan step because credits were rejected', async () => {
    const h = harness();
    const error = Object.assign(new Error('Not enough credits'), { name: 'InsufficientCreditsError' });
    h.processAssistantTurn.mockRejectedValue(error);
    await expect(h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0])))
      .resolves.toMatchObject({ executionStatus: 'insufficient_credits', isDone: false });
    expect(h.persisted.steps[0].status).toBe('in_progress');
    expect(h.persisted.steps[0].completed_at).toBeNull();
    expect(h.updateInstancePlanCore.mock.calls.some(([request]) => request.steps.some((step: any) => ['completed', 'failed'].includes(step.status)))).toBe(false);
  });

  it.each(['conversation', 'plan step'])('ends the action on a durable %s credit result without a reply or respawn', async stage => {
    const h = harness();
    if (stage === 'plan step') h.processAssistantTurn.mockResolvedValueOnce(h.result([], true, 'Plan ready'));
    h.processAssistantTurn.mockResolvedValue({ creditExhausted: true, isDone: false, messages: [] });
    const response = await h.run();
    expect(response).toMatchObject({ success: false, code: 'INSUFFICIENT_CREDITS', execution_status: 'paused',
      message: 'Tus créditos se han agotado.', next_credit_reset_at: '2026-11-01T00:00:00.000Z' });
    expect(response).not.toHaveProperty('assistant_response');
    expect(h.pauseAssistantForCreditsStep).toHaveBeenCalledTimes(1);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(stage === 'plan step' ? 2 : 1);
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('does not duplicate the user log already persisted by the HTTP route', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Finished'));
    await h.run({ userMessageLogId: 'route-user-log' });
    expect(h.persistUserMessageStep).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).toHaveBeenCalledWith('route-user-log', 0);
  });

  it('does not announce a pause or a failure if its status cannot be confirmed', async () => {
    const h = harness();
    const original = new Error('Context failed');
    h.prepareAssistantContext.mockRejectedValue(original);
    h.pauseInterruptedAssistantStep.mockResolvedValue('unconfirmed');
    const result = await h.run();
    expect(result).toMatchObject({ success:false, execution_status:'unconfirmed' });
    expect(JSON.stringify(result)).not.toContain(original.message);
    expect(h.pauseInterruptedAssistantStep).toHaveBeenCalledTimes(1);
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
  });

  it('checkpoints a single unfinished turn even without a workflow lock token', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(h.doTurn);
    const response = await h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0]));
    expect(response).toMatchObject({ executionStatus: 'checkpointed', isDone: false, turns: 1, messages: [] });
    expect(h.effects()).toBe(1);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.persisted.steps[0]).toMatchObject({ status: 'in_progress', completed_at: null,
      result: { preserved: true, assistant_execution: { version: 1, state: 'exhausted', turns: 1 } } });
    expect(h.persisted.steps[0].result.assistant_execution.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call-1' });
    expect(h.updateInstancePlanCore.mock.calls.some(([request]) => request.steps.some((step: any) => step.status === 'completed'))).toBe(false);
    expect(h.planSteps.executePlanStep.maxRetries).toBe(0);
    expect(h.updateInstancePlanCore.mock.calls.every(([, options]) => options?.trustedRunner === true)).toBe(true);
  });

  it.each([
    ['exhausted', false], ['unknown', true], ['completed', false], ['checkpointed', true],
  ] as const)('does not advance or deliver partial work on an incompatible %s / isDone=%s receipt', async (status, isDone) => {
    const h = harness();
    h.processAssistantTurn.mockResolvedValue(h.result([], true, 'Plan ready'));
    // Simulate already-serialized or incompatible worker results, outside the current TS contract.
    const execute = jest.spyOn(h.planSteps, 'executePlanStep').mockResolvedValueOnce({
      ...h.result([], isDone, 'Unfinished step text'), executionStatus: status, turns: 1, resumeFromStepId: 'step-1',
    } as never);
    const response = await h.run();
    expect(response).toMatchObject({ success: false, execution_status: 'paused', code: 'PLAN_RECONCILIATION_REQUIRED',
      resumable: false, plan_id: 'plan', plan_step_id: 'step-1' });
    expect(response).not.toHaveProperty('assistant_response');
    expect(h.pauseUserMessageStep).toHaveBeenCalledWith('user-log', 0);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.pauseAssistantForCreditsStep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('recognizes the explicit credit flag in a previously saved legacy step result', async () => {
    const h = harness();
    h.processAssistantTurn.mockResolvedValueOnce(h.result([], true, 'Plan ready'));
    const execute = jest.spyOn(h.planSteps, 'executePlanStep').mockResolvedValueOnce({
      ...h.result([]), executionStatus: 'exhausted', creditExhausted: true, turns: 1, resumeFromStepId: 'step-1',
    } as never);
    expect(await h.run()).toMatchObject({ success: false, execution_status: 'paused', code: 'INSUFFICIENT_CREDITS' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.pauseAssistantForCreditsStep).toHaveBeenCalledTimes(1);
  });

  it('re-reads the scoped current checkpoint even when passed a stale pending step', async () => {
    const h = harness();
    const stalePlan = clone(h.persisted);
    const staleStep = clone(h.persisted.steps[0]);
    h.processAssistantTurn.mockImplementation(h.doTurn);
    await h.planSteps.executePlanStep(h.context, stalePlan, staleStep);
    const saved = clone(h.persisted.steps[0].result.assistant_execution.messages);
    h.processAssistantTurn.mockClear();
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Finished'));
    await h.planSteps.executePlanStep(h.context, stalePlan, staleStep);
    expect(h.processAssistantTurn.mock.calls[0][1]).toEqual(saved);
    expect(h.effects()).toBe(1);
    expect(h.query.eq).toHaveBeenCalledWith('id', 'plan');
    expect(h.query.eq).toHaveBeenCalledWith('instance_id', 'instance');
    expect(h.query.eq).toHaveBeenCalledWith('site_id', 'site');
  });

  it('cannot replay a stale exhausted checkpoint already consumed by another execution', async () => {
    const h = harness();
    h.persisted.steps[0].status = 'in_progress';
    h.persisted.steps[0].result.assistant_execution = {
      version: 1, state: 'exhausted', turns: 10, messages: [{ role: 'user', content: 'stale continuation' }],
    };
    const stalePlan = clone(h.persisted);
    const staleStep = clone(h.persisted.steps[0]);
    h.persisted.steps[0].result.assistant_execution = { version: 1, state: 'running' };
    await expect(h.planSteps.executePlanStep(h.context, stalePlan, staleStep)).rejects.toThrow('uncertain effects');
    expect(h.processAssistantTurn).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
  });

  it.each(['completed', 'cancelled', 'failed', 'missing'])('rejects stale runnable inputs when the current step is %s', async state => {
    const h = harness();
    const stalePlan = clone(h.persisted);
    const staleStep = clone(h.persisted.steps[0]);
    if (state === 'missing') h.persisted.steps.shift();
    else h.persisted.steps[0].status = state;
    await expect(h.planSteps.executePlanStep(h.context, stalePlan, staleStep)).rejects.toThrow('not runnable');
    expect(h.processAssistantTurn).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
  });

  it.each([
    { data: null, error: { message: 'database unavailable' } },
    { data: null, error: null },
  ])('fails closed when authoritative scoped state cannot be loaded: %j', async readResult => {
    const h = harness();
    h.maybeSingle.mockResolvedValue(readResult);
    await expect(h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0])))
      .rejects.toThrow('Failed to load authoritative plan');
    expect(h.processAssistantTurn).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
  });

  it.each([{ success: false, error: 'storage unavailable' }, undefined])('requires an acknowledged start checkpoint before any effects: %j', async writeResult => {
    const h = harness();
    h.updateInstancePlanCore.mockResolvedValue(writeResult);
    h.processAssistantTurn.mockImplementation(h.doTurn);
    await expect(h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0])))
      .rejects.toThrow('Failed to persist plan step start checkpoint');
    expect(h.processAssistantTurn).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore.mock.calls[0][1]).toEqual({ trustedRunner: true, expectedUpdatedAt: h.persisted.updated_at });
    expect(h.effects()).toBe(0);
  });

  it('does not advertise resumability when continuation persistence returns success:false', async () => {
    const h = harness();
    const stalePlan = clone(h.persisted);
    const staleStep = clone(h.persisted.steps[0]);
    const write = h.updateInstancePlanCore.getMockImplementation()!;
    h.updateInstancePlanCore.mockImplementation(async (request, options) => {
      if (request.steps[0].result?.assistant_execution?.state === 'exhausted') return { success: false, error: 'checkpoint unavailable' };
      return write(request, options);
    });
    h.processAssistantTurn.mockImplementation(h.doTurn);
    await expect(h.planSteps.executePlanStep(h.context, stalePlan, staleStep))
      .rejects.toThrow('Failed to persist plan step continuation checkpoint: checkpoint unavailable');
    expect(h.effects()).toBe(1);
    expect(h.persisted.steps[0].result.assistant_execution.state).toBe('running');
    await expect(h.planSteps.executePlanStep(h.context, stalePlan, staleStep)).rejects.toThrow('uncertain effects');
    expect(h.effects()).toBe(1);
  });

  it('does not claim workflow success when completion persistence returns success:false', async () => {
    const h = harness();
    const write = h.updateInstancePlanCore.getMockImplementation()!;
    h.updateInstancePlanCore.mockImplementation(async (request, options) => {
      if (request.steps[0].status === 'completed') return { success: false, error: 'completion unavailable' };
      return write(request, options);
    });
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Finished'));
    expect(await h.run()).toMatchObject({ success: false, execution_status: 'paused', reason:'execution_interrupted' });
    expect(h.pauseInterruptedAssistantStep).toHaveBeenCalledWith(expect.objectContaining({ userMessageLogId:'user-log' }), 'execution_interrupted');
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
    expect(h.redis.eval.mock.calls.map(([lua]) => lua.includes('EXPIRE'))).toEqual([true, false]);
    expect(h.persisted.steps[0]).toMatchObject({ status: 'in_progress', result: { assistant_execution: { state: 'running' } } });
    expect(h.persisted.steps[1].status).toBe('pending');
  });

  it('resumes persisted history rather than replaying prior turns, then clears the checkpoint on completion', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(h.doTurn);
    await h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0]));
    const saved = clone(h.persisted.steps[0].result.assistant_execution.messages);
    const baseline = h.persisted.steps[0].started_at;
    h.processAssistantTurn.mockClear();
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result([...messages, { role: 'assistant', content: 'Finished' }], true, 'Finished'));
    const completed = await h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0]));
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.processAssistantTurn.mock.calls[0][1]).toEqual(saved);
    expect(h.processAssistantTurn.mock.calls[0][0].executionOptions.cycle_baseline_at).toBe(baseline);
    expect(h.effects()).toBe(1);
    expect(completed).toMatchObject({ executionStatus: 'completed', isDone: true, turns: 1 });
    expect(h.persisted.steps[0]).toMatchObject({ status: 'completed', actual_output: 'Finished', started_at: baseline,
      result: { preserved: true, assistant_execution: null } });
    expect(h.persisted.steps[0].completed_at).toEqual(expect.any(String));
  });

  it('supports repeated tokenless turns without resetting cumulative progress', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(h.doTurn);
    await h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0]));
    const firstHistory = clone(h.persisted.steps[0].result.assistant_execution.messages);
    await h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0]));
    expect(h.processAssistantTurn.mock.calls[1][1]).toEqual(firstHistory);
    expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({ state: 'exhausted', turns: 2 });
    expect(h.effects()).toBe(2);
  });

  it('continues an older tokenless checkpoint past 100 without using the saved turn count as a budget', async () => {
    const h = harness();
    const history = [{ role: 'user', content: 'Existing progress' }];
    Object.assign(h.persisted.steps[0], { status: 'in_progress', result: {
      assistant_execution: { version: 1, state: 'exhausted', turns: 100, messages: history },
    } });
    const run = () => h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0]));
    h.processAssistantTurn.mockImplementationOnce(h.doTurn)
      .mockImplementationOnce(async (_ctx, messages) => h.result(messages, true, 'Finished'));
    await expect(run()).resolves.toMatchObject({ executionStatus: 'checkpointed', turns: 1 });
    expect(h.processAssistantTurn.mock.calls[0][1]).toEqual(history);
    expect(h.persisted.steps[0].result.assistant_execution.turns).toBe(101);
    await expect(run()).resolves.toMatchObject({ executionStatus: 'completed', turns: 1 });
    expect(h.processAssistantTurn.mock.calls[1][1].at(-1)).toMatchObject({ tool_call_id: 'call-1' });
    expect(h.persisted.steps[0].status).toBe('completed');
  });

  it('requires reconciliation after a transport failure, without replaying effects or terminating the step', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementationOnce(h.doTurn).mockRejectedValueOnce(new Error('transport failed after effect'));
    const execute = () => h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0]));
    await expect(execute()).resolves.toMatchObject({ executionStatus: 'checkpointed', turns: 1 });
    await expect(execute()).resolves.toMatchObject({ executionStatus:'reconciliation_required', isDone:false });
    expect(h.persisted.status).toBe('paused');
    expect(h.persisted.steps[0]).toMatchObject({ status:'in_progress', completed_at:null, result:{assistant_execution:{state:'running'}} });
    expect(h.persisted.steps[1].status).toBe('pending');
    h.persisted.status = 'in_progress'; // An explicit restart must not erase the consumed checkpoint.
    await expect(execute()).rejects.toThrow('uncertain effects');
    expect(h.effects()).toBe(1);
    expect(h.planSteps.executePlanStep.maxRetries).toBe(0);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(2);
    expect(h.updateInstancePlanCore.mock.calls.some(([request]) => request.steps?.some((step: any) => step.status === 'completed'))).toBe(false);
  });

  it('does not consume a recovery interruption envelope as a completed or resumable plan turn', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementationOnce(h.doTurn).mockResolvedValueOnce({
      recoveryUnavailable: true, recoveryCode: 'conflict', isDone: false, text: '',
    });
    const execute = () => h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0]));
    await expect(execute()).resolves.toMatchObject({ executionStatus: 'checkpointed', turns: 1 });
    await expect(execute()).resolves.toMatchObject({ executionStatus:'reconciliation_required', isDone:false });
    expect(h.effects()).toBe(1);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(2);
    expect(h.planSteps.executePlanStep.maxRetries).toBe(0);
    expect(h.persisted.status).toBe('paused');
    expect(h.persisted.steps[0]).toMatchObject({ status:'in_progress', completed_at:null, result:{assistant_execution:{state:'running'}} });
    expect(h.persisted.steps[1].status).toBe('pending');
    expect(h.updateInstancePlanCore.mock.calls.some(([request]) => request.steps?.some((step: any) => step.status === 'completed'))).toBe(false);
  });

  it('refuses stale checkpoint replay if continuation persistence fails after effects', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(h.doTurn);
    const write = h.updateInstancePlanCore.getMockImplementation()!;
    h.updateInstancePlanCore.mockImplementation(async request => {
      if (request.steps[0].result?.assistant_execution?.state === 'exhausted') throw new Error('checkpoint storage unavailable');
      return write(request);
    });
    await expect(h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0])))
      .rejects.toThrow('checkpoint storage unavailable');
    expect(h.effects()).toBe(1);
    expect(h.persisted.steps[0].result.assistant_execution.state).toBe('running');
    await expect(h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0])))
      .rejects.toThrow('uncertain effects');
    expect(h.effects()).toBe(1);
  });

  it('rejects a malformed continuation instead of restarting it', async () => {
    const h = harness();
    h.persisted.steps[0].result.assistant_execution = { version: 1, state: 'exhausted', messages: [] };
    await expect(h.planSteps.executePlanStep(h.context, clone(h.persisted), clone(h.persisted.steps[0])))
      .rejects.toThrow('refusing to replay');
    expect(h.processAssistantTurn).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
  });

  it('does not treat an unrecognized checkpoint state as a pristine step', async () => {
    const h = harness();
    h.persisted.steps[0].status = 'in_progress';
    h.persisted.steps[0].result.assistant_execution = { version:1, state:'unknown', messages:[{role:'user',content:'Earlier work'}] };
    await expect(h.planSteps.executePlanStep(h.context, h.persisted, h.persisted.steps[0])).rejects.toThrow();
    expect(h.processAssistantTurn).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
  });

  it('passes the original user log to a background continuation without claiming completion', async () => {
    const h = harness();
    // The generic 20-turn conversation bound still applies before plan handoff.
    for (let turn = 0; turn < 20; turn++) h.processAssistantTurn.mockResolvedValueOnce(h.result([], true, ''));
    const response = await h.run({ userMessageLogId: 'route-user-log' });
    expect(response).toMatchObject({ success: false, execution_status: 'continuing' });
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(20);
    expect(h.spawnSilentContinueStep).toHaveBeenCalledWith(expect.objectContaining({ userMessageLogId: 'route-user-log' }));
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
  });

  it('workflow preserves successful completion and executes subsequent steps only after actual completion', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Finished'));
    const response = await h.run();
    expect(response.message).toBe('Plan execution completed successfully');
    expect(h.persisted.steps.map((step: any) => step.status)).toEqual(['completed', 'completed']);
    expect(h.completeUserMessageStep).toHaveBeenCalledWith('user-log', 0);
    expect(h.redis.eval.mock.calls.map(([lua]) => lua.includes('EXPIRE'))).toEqual([true, true, false]);
  });

  it('does not treat a linked-requirement retry acknowledgement as permission to bypass cron ownership', async () => {
    const h = harness();
    h.context.hasLinkedRequirement = true;
    h.context.executionOptions.requirement_id = 'requirement';
    h.context.initialMessage = 'reintenta';
    h.persisted.metadata = { requirement_id: 'requirement' };
    h.persisted.steps[0].status = 'in_progress';
    const before = clone(h.persisted);
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Retry queued'));

    await h.run({ userMessageLogId: 'route-user-log' }, 'reintenta');

    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.processAssistantTurn.mock.calls[0][1]).toEqual([{ role: 'user', content: 'reintenta' }]);
    // The interactive Redis lock is not a requirement cron run/generation fence.
    // Its executor must stay off even if the model's final text claims a retry.
    expect(h.redis.set).not.toHaveBeenCalled();
    expect(h.redis.eval).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.persisted).toEqual(before);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('hands off a requirement created during the first turn without executing or cancelling its pending plan', async () => {
    const h = harness();
    h.processAssistantTurn.mockImplementation(async (_context, messages) => {
      h.persisted.metadata = { requirement_id: 'created-during-turn' };
      h.persisted.steps[0].metadata = { backlog_item_id: 'pending-item' };
      return h.result(messages, true, 'Research queued');
    });

    const response = await h.run({ userMessageLogId: 'first-user-log' });

    expect(response).toMatchObject({ execution_status: 'awaiting_requirement_runner', managed_work_resumed: false });
    expect(h.context.hasLinkedRequirement).toBe(false);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.persisted.steps.map((step: any) => step.status)).toEqual(['pending', 'pending']);
    expect(h.redis.set).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).toHaveBeenCalledWith('first-user-log', 0);
  });

  it('uses the persisted instance assignment even before a requirement status or plan binding exists', async () => {
    const h = harness();
    h.resolveAssistantPlanOwnership.mockResolvedValue({ state: 'managed', requirementId: 'assigned', runnable: true });
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Queued'));
    await expect(h.run()).resolves.toMatchObject({ execution_status: 'awaiting_requirement_runner' });
    expect(h.redis.set).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).toHaveBeenCalled();
  });

  it('pauses without cancellation or success when ownership cannot be established', async () => {
    const h = harness();
    h.resolveAssistantPlanOwnership.mockResolvedValue({ state: 'unavailable', reason: 'ownership_lookup_failed' });
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Queued'));
    const response = await h.run();
    expect(response).toMatchObject({ success: false, execution_status: 'paused', code: 'PLAN_OWNERSHIP_UNAVAILABLE',
      managed_work_resumed: false, message: expect.stringContaining('ownership') });
    expect(response).not.toHaveProperty('assistant_response');
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.redis.set).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.pauseUserMessageStep).toHaveBeenCalled();
  });

  it.each(['contended', 'unavailable'])('reports lock state %s without a reply or another turn', async state => {
    const h = harness();
    if (state === 'contended') h.redis.set.mockResolvedValue(null);
    else h.redis.set.mockRejectedValue(new Error('Offline lock failure'));
    h.processAssistantTurn.mockResolvedValue(h.result([], true, 'Plan ready'));
    const response = await h.run();
    expect(response).toMatchObject({ instance_id: 'instance', status: 'active', success: false,
      message: `Plan execution skipped because the lock is ${state}` });
    expect(response).not.toHaveProperty('assistant_response');
    expect(h.pauseUserMessageStep).toHaveBeenCalledWith('user-log', 0);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  it('rechecks ownership inside the step if a requirement claims the plan after admission', async () => {
    const h = harness();
    h.resolveAssistantPlanOwnership
      .mockResolvedValueOnce({ state: 'standalone' })
      .mockResolvedValue({ state: 'managed', requirementId: 'concurrent-assignment', runnable: true });
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Queued'));
    await expect(h.run()).resolves.toMatchObject({ execution_status: 'awaiting_requirement_runner', assistant_response: 'Queued' });
    expect(h.redis.set).toHaveBeenCalledTimes(1);
    expect(h.redis.eval.mock.calls.map(([lua]) => lua.includes('EXPIRE'))).toEqual([true, false]);
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.completeUserMessageStep).toHaveBeenCalled();
  });

  it.each(['running', 'exhausted'])('does not hand an interrupted %s interactive checkpoint to cron', async state => {
    const h = harness();
    h.persisted.metadata = { requirement_id: 'managed' };
    h.persisted.steps[0].result.assistant_execution = { version: 1, state, messages: [{ role: 'tool', content: 'effect already ran' }] };
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Continue'));
    await expect(h.run()).resolves.toMatchObject({ success: false, execution_status: 'paused' });
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.redis.set).not.toHaveBeenCalled();
    expect(h.pauseUserMessageStep).toHaveBeenCalled();
  });

  it.each(['running', 'exhausted'])('preserves a sibling %s checkpoint when ownership changes after admission', async state => {
    const h = harness();
    h.persisted.steps[1].status = 'in_progress';
    h.persisted.steps[1].result = { assistant_execution: { version: 1, state, messages: [{ role: 'tool', content: 'prior effect' }] } };
    h.redis.set.mockImplementation(async () => {
      h.persisted.metadata = { requirement_id: 'new-owner' };
      return 'OK';
    });
    h.processAssistantTurn.mockImplementation(async (_context, messages) => h.result(messages, true, 'Continue'));
    const response = await h.run();
    expect(response).toMatchObject({ success: false, execution_status: 'paused', code: 'PLAN_OWNERSHIP_UNAVAILABLE',
      managed_work_resumed: false, message: expect.stringContaining('ownership') });
    expect(response).not.toHaveProperty('assistant_response');
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.redis.eval.mock.calls.map(([lua]) => lua.includes('EXPIRE'))).toEqual([true, false]);
    expect(h.pauseUserMessageStep).toHaveBeenCalled();
  });
});