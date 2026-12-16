import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import { harness } from './helpers/plan-exhaustion-runtime';

const start = { executionMode: 'direct', callerSource: 'interactive', planControlSession: true, catalogUserSession: true } as const;
const report = 'Inventory is recorded. Reconciliation is still pending.';

describe('standalone Ask plan turn budget', () => {
  beforeEach(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it.each(['native start', 'harness', 'legacy'])('%s: checkpoints 100 work turns, then delivers one report without starting more work', async mode => {
    const h = harness();
    const execute = jest.spyOn(h.planSteps, 'executePlanStep');
    const planId = h.persisted.id = randomUUID();
    const actionId = randomUUID();
    h.context.instance.user_id = 'user';
    const options = mode === 'native start' ? start : mode === 'harness' ? { executionMode: 'harness' as const } : {};
    h.processAssistantTurn.mockImplementation(async (ctx, messages) => {
      if (!ctx.executionOptions.step_id) return mode === 'native start'
        ? { ...h.result(messages), requestedPlanId: planId } : h.result(messages, true, 'Starting the plan');
      if (h.effects() < 100) return h.doTurn(ctx, messages);
      // An unfinished generation must get the safe fallback, not its partial text.
      if (mode === 'legacy') return h.result(messages, false, 'Misleading partial output');
      return h.result([...messages, { role: 'assistant', content: report }], true, report);
    });

    const outcome = await h.run({ ...options, userMessageLogId: actionId });
    expect(outcome).toMatchObject({ execution_status: 'progress_report', success: false, resumable: true,
      plan_id: planId, plan_step_id: 'step-1', usage: { totalTokens: 12 },
      assistant_response: mode === 'legacy' ? expect.stringMatching(/incomplete/i) : report });
    expect(outcome.assistant_response).not.toBe('Misleading partial output');
    expect(outcome).not.toHaveProperty('output');
    expect(execute).toHaveBeenCalledTimes(101);
    const token = h.redis.set.mock.calls[0][1];
    expect(token).toEqual(expect.any(String));
    for (const [i, [, plan, step, controlActionId, lockToken, orphan, lastTurn]] of execute.mock.calls.entries()) {
      expect([plan.id, step.id, controlActionId, lockToken, orphan, lastTurn ?? false])
        .toEqual([planId, 'step-1', mode === 'native start' ? actionId : undefined, token, undefined, i === 100 ? 'step' : false]);
    }
    // The worker reloads each saved turn (including its tool receipt) before making another inference.
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(102); // One chat handoff, plus the 101 step invocations.
    const checkpoints = h.updateInstancePlanCore.mock.calls.map(([request]) => request.steps[0].result.assistant_execution)
      .filter(cp => cp?.state === 'exhausted');
    expect(checkpoints.map(cp => cp.turns)).toEqual(Array.from({ length: 101 }, (_, i) => i + 1));
    for (let i = 1; i <= 100; i++) {
      const nextMessages = h.processAssistantTurn.mock.calls[i + 1][1];
      expect(nextMessages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: `call-${i}` });
    }
    expect(h.persisted.status).toBe('paused');
    expect(h.persisted.steps[0]).toMatchObject({ status: 'in_progress', completed_at: null, actual_output: outcome.assistant_response });
    expect(h.persisted.steps[1].status).toBe('pending');
    expect(h.redis.set).toHaveBeenCalledTimes(1);
    expect(h.redis.eval.mock.calls.map(([script]) => script.includes('EXPIRE'))).toEqual([...Array(101).fill(true), false]);
    expect(h.redis.eval.mock.calls.at(-1)?.slice(1)).toEqual([1, `workflow_lock:plan:${planId}`, token]);
    expect(h.completeUserMessageStep).toHaveBeenCalledTimes(1);
    expect(h.completeUserMessageStep.mock.calls[0].slice(0, 2)).toEqual([actionId, 0]);
    expect(h.pauseUserMessageStep).not.toHaveBeenCalled();
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
    expect(h.markAssistantFailedStep).not.toHaveBeenCalled();

    if (mode !== 'native start') return;
    // A new manual start has its own receipt and reopens the paused plan, not the old action.
    const nextAction = randomUUID();
    const savedHistory = checkpoints.at(-1).messages;
    execute.mockClear();
    h.processAssistantTurn.mockClear().mockImplementation(async (ctx, messages) => {
      if (!ctx.executionOptions.step_id) {
        h.persisted.status = 'in_progress'; // Simulate the authorized start transition at the storage boundary.
        return { ...h.result(messages), requestedPlanId: planId };
      }
      await ctx.customTools.find((tool: any) => tool.name === 'plan_result').execute({ status: 'completed', summary: 'Reconciled.' });
      return h.result(messages, true, 'Reconciled.');
    });
    expect(await h.run({ ...start, userMessageLogId: nextAction }, 'Resume the plan')).toMatchObject({
      plan_id: planId, message: 'Plan execution completed successfully' });
    expect(execute.mock.calls.map(([, , step, action]) => [step.id, action])).toEqual([['step-1', nextAction], ['step-2', nextAction]]);
    expect(h.processAssistantTurn.mock.calls[1][1]).toEqual(savedHistory);
    expect(h.effects()).toBe(100);
    expect(h.persisted.steps.map((step: any) => step.status)).toEqual(['completed', 'completed']);
  });

  it.each([100, 101])('advances on explicit completion at turn %i without another call on that step', async completeOn => {
    const h = harness();
    const execute = jest.spyOn(h.planSteps, 'executePlanStep');
    let turns = 0;
    h.processAssistantTurn.mockImplementation(async (ctx, messages) => {
      if (!ctx.executionOptions.step_id) return h.result(messages, true, 'Starting the plan');
      if (ctx.executionOptions.step_id === 'step-1' && ++turns < completeOn) return h.result(messages);
      await ctx.customTools.find((tool: any) => tool.name === 'plan_result').execute({ status: 'completed', summary: 'Delivered.' });
      return h.result(messages, true, 'Delivered.');
    });
    expect(await h.run({ executionMode: 'harness' })).toMatchObject({ message: 'Plan execution completed successfully' });
    expect(turns).toBe(completeOn);
    expect(execute.mock.calls.map(([, , step]) => step.id)).toEqual([...Array(completeOn).fill('step-1'), 'step-2']);
    expect(execute.mock.calls.filter(args => args[6]).map(args => args[2].id)).toEqual(completeOn === 101 ? ['step-1'] : []);
    expect(h.persisted.steps.map((step: any) => step.status)).toEqual(['completed', 'completed']);
    expect(h.completeUserMessageStep).toHaveBeenCalledTimes(1);
  });
});