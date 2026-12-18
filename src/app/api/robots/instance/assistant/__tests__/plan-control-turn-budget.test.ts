import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import { harness } from './helpers/plan-exhaustion-runtime';

const start = { executionMode: 'direct', callerSource: 'interactive', planControlSession: true, catalogUserSession: true } as const;

describe('continuous standalone plan execution', () => {
  beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it.each(['native start', 'harness', 'legacy'])('%s: continues past 100 turns per step and 500 per workflow with no reporting turn', async mode => {
    const h = harness();
    const execute = jest.spyOn(h.planSteps, 'executePlanStep');
    const actionId = randomUUID();
    const planId = h.persisted.id = randomUUID();
    h.context.instance.user_id = 'user';
    const stepIds = Array.from({ length: 5 }, (_, i) => `step-${i + 1}`);
    h.persisted.steps = stepIds.map((id, i) => ({ ...h.persisted.steps[0], id, order: i + 1 }));
    const options = mode === 'native start' ? start : mode === 'harness' ? { executionMode: 'harness' as const } : {};
    const checkpointsPerStep = 102;
    const turnsPerStep = checkpointsPerStep + 1;
    let turns = 0;
    h.processAssistantTurn.mockImplementation(async (ctx, messages) => {
      if (!ctx.executionOptions.step_id) return mode === 'native start'
        ? { ...h.result(messages), requestedPlanId: planId } : h.result(messages, true, 'Starting the plan');
      const index = Math.floor(turns / turnsPerStep);
      const turnInStep = turns++ % turnsPerStep;
      expect(ctx.executionOptions.step_id).toBe(stepIds[index]); // Also fails a runaway mock.
      expect(ctx.preResponseOnly).not.toBe(true);
      if (turnInStep > 0) expect(messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: `call-${h.effects()}` });
      if (turnInStep < checkpointsPerStep) return h.doTurn(ctx, messages);
      const summary = `Delivered ${stepIds[index]}`;
      return mode === 'legacy' ? h.result(messages, true, summary) : h.reportTurn(ctx, messages, { status: 'completed', summary });
    });

    const outcome = await h.run({ ...options, userMessageLogId: actionId });
    expect(outcome).toMatchObject({ plan_id: planId, message: 'Plan execution completed successfully', assistant_response: 'Delivered step-5' });
    const expectedSteps = stepIds.flatMap(id => Array(turnsPerStep).fill(id));
    expect(execute.mock.calls.map(args => args[2].id)).toEqual(expectedSteps);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1 + expectedSteps.length);
    expect(h.effects()).toBe(stepIds.length * checkpointsPerStep);
    const token = h.redis.set.mock.calls[0][1];
    expect(token).toEqual(expect.any(String));
    expect(execute.mock.calls.every(([, plan, , action, lock, ...extra]) => plan.id === planId &&
      action === (mode === 'native start' ? actionId : undefined) && lock === token && extra.length === 0)).toBe(true);
    const checkpoints = h.updateInstancePlanCore.mock.calls.map(([request]) => request.steps[0])
      .filter(step => step.result.assistant_execution?.state === 'exhausted');
    for (const id of stepIds) {
      expect(checkpoints.filter(step => step.id === id).map(step => step.result.assistant_execution.turns))
        .toEqual(Array.from({ length: checkpointsPerStep }, (_, i) => i + 1));
    }
    expect(h.persisted.steps.map((step: any) => [step.status, step.actual_output])).toEqual(stepIds.map(id => ['completed', `Delivered ${id}`]));
    expect(h.updateInstancePlanCore.mock.calls.some(([request]) => request.status === 'paused')).toBe(false);
    expect(h.redis.set).toHaveBeenCalledTimes(1);
    expect(h.redis.eval.mock.calls.map(([script]) => script.includes('EXPIRE'))).toEqual([...expectedSteps.map(() => true), false]);
    expect(h.redis.eval.mock.calls.at(-1)?.slice(1)).toEqual([1, `workflow_lock:plan:${planId}`, token]);
    expect(h.completeUserMessageStep.mock.calls).toEqual([[actionId, 0]]);
    expect(h.pauseUserMessageStep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();
  });

  it.each(['start receipt', 'lock'])('does not start more work when the %s is lost after checkpoint 101', async lost => {
    const h = harness();
    const planId = h.persisted.id = randomUUID();
    h.context.instance.user_id = 'user';
    let turns = 0;
    h.processAssistantTurn.mockImplementationOnce(async (_ctx, messages) => ({ ...h.result(messages), requestedPlanId: planId }))
      .mockImplementation(async (ctx, messages) => {
        if (++turns === 101) {
          if (lost === 'start receipt') h.confirmedPlanControlStart.mockResolvedValue(false);
          else h.redis.eval.mockResolvedValue(0);
        }
        if (turns > 101) throw new Error('Unexpected dispatch after loss of authority');
        return h.doTurn(ctx, messages);
      });
    expect(await h.run({ ...start, userMessageLogId: randomUUID() })).toMatchObject({
      success: false, execution_status: 'paused', code: 'PLAN_OWNERSHIP_UNAVAILABLE',
    });
    expect(turns).toBe(101);
    expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({ state: 'exhausted', turns });
    expect(h.persisted.steps[1].status).toBe('pending');
    expect(h.pauseUserMessageStep).toHaveBeenCalledTimes(1);
    expect(h.completeUserMessageStep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.redis.set).toHaveBeenCalledTimes(1);
  });

  it.each([1, 100, 103])('stops on confirmed cancellation at turn %i without pausing or resuming the plan', async cancelOn => {
    const h = harness();
    const explanation = 'The request was withdrawn; the plan has been cancelled.';
    h.processAssistantTurn.mockResolvedValueOnce(h.result([], true, 'Starting the plan'));
    let turn = 0;
    const execute = jest.spyOn(h.planSteps, 'executePlanStep').mockImplementation(async () => ({
      ...h.result([{ role: 'tool', content: 'internal worker transcript' }]), isDone: false, turns: 1,
      executionStatus: ++turn >= cancelOn ? 'cancelled' : 'checkpointed', text: explanation,
    }));
    const outcome = await h.run({ executionMode: 'harness', userMessageLogId: 'original-action' });
    expect(outcome).toMatchObject({ execution_status: 'cancelled', success: false, resumable: false,
      assistant_response: explanation, plan_id: h.persisted.id, plan_step_id: 'step-1' });
    expect(JSON.stringify(outcome)).not.toContain('internal worker transcript');
    expect(execute.mock.calls.map(args => args[2].id)).toEqual(Array(cancelOn).fill('step-1'));
    expect(h.completeUserMessageStep.mock.calls).toEqual([['original-action', 0, undefined]]);
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled(); // Only the worker owns the plan write.
    expect(h.pauseUserMessageStep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.redis.eval.mock.calls.map(args => args.slice(1))).toEqual([[1, `workflow_lock:plan:${h.persisted.id}`, h.redis.set.mock.calls[0][1]]]);
  });
});