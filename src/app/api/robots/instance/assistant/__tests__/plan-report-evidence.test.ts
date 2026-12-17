import { jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { harness } from './helpers/plan-exhaustion-runtime';

describe('manual plan report evidence', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const logId = randomUUID();
  const listPage = { action: 'list', logs: [], has_more: false, next_cursor: null };
  const listArgs = { request: { action: 'list', query: null, before: null, log_type: null, limit: 10 }, thought_process: '' };
  const readArgs = { action: 'read', log_id: logId, offset: 0 };
  const readPage = { action: 'read', id: logId, created_at: '2026-10-01T12:00:00Z', log_type: 'tool_call', tool_name: null,
    content: '{}', offset: 0, total_chars: 2, has_more: false, next_offset: null, is_partial: false };
  const updateArgs = { action: 'update', record_id: logId, title: 'Updated inventory' };
  const updated = { success: true, data: { id: logId } };
  function routed(name: string, args: object, reply: object) {
    return { name: 'tools', args: { name, action: 'call', args: JSON.stringify(args) }, reply };
  }
  function reportWith(call: { name: string; args: Record<string, unknown>; reply: object }) {
    const h = harness();
    h.processAssistantTurn.mockImplementationOnce((ctx, messages) =>
      h.reportTurn(ctx, messages, { status: 'failed', summary: 'More work remains' }, [{ ...call, id: randomUUID() }]));
    const run = () => h.planSteps.executePlanStep({ ...h.context, executionMode: 'harness' }, h.persisted, h.persisted.steps[0], undefined, 'lock');
    return { h, run };
  }

  it.each([
    ['missing native result', { success: true, name: 'record' }],
    ['null native result', { success: true, name: 'record', result: null }],
    ['unknown native result', { success: true, name: 'record', result: {} }],
    ['receipt for a different tool', { success: true, name: 'instance_history', result: updated }],
    ['receipt for a different record', { success: true, name: 'record', result: { success: true, data: { id: randomUUID() } } }],
    ['history page in place of a write receipt', { success: true, name: 'record', result: listPage }],
  ] as const)('keeps the consumed checkpoint fenced for a routed mutation with %s', async (_reason, reply) => {
    const { h, run } = reportWith(routed('record', updateArgs, reply));
    await expect(run()).resolves.toMatchObject({ executionStatus: 'reconciliation_required', isDone: false });
    expect(h.persisted.status).toBe('paused');
    expect(h.persisted.steps[0].result.assistant_execution.state).toBe('running');
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['native list', { name: 'instance_history', args: listArgs, reply: listPage }],
    ['routed list', routed('instance_history', listArgs, { success: true, name: 'instance_history', result: listPage })],
    ['native read', { name: 'instance_history', args: readArgs, reply: readPage }],
    ['confirmed routed update', routed('record', updateArgs, { success: true, name: 'record', result: updated })],
    ['explicit pre-dispatch rejection', routed('record', updateArgs, { success: false, name: 'record', executed: false })],
  ] as const)('saves the failed attempt and its receipt for a %s', async (_kind, call) => {
    const { h, run } = reportWith(call);
    await expect(run()).resolves.toMatchObject({ executionStatus: 'checkpointed', isDone: false });
    const checkpoint = h.persisted.steps[0].result.assistant_execution;
    expect(checkpoint.state).toBe('exhausted');
    expect(checkpoint.messages).toContainEqual(expect.objectContaining({ role: 'tool', name: call.name, content: JSON.stringify(call.reply) }));
    expect(h.persisted.status).toBe('in_progress');
  });

  it.each([
    ['missing page fields', listArgs, { action: 'list' }],
    ['different action', readArgs, listPage],
    ['different log', readArgs, { ...readPage, id: randomUUID() }],
  ] as const)('does not settle a history read on %s', async (_kind, args, reply) => {
    const { run } = reportWith({ name: 'instance_history', args, reply });
    await expect(run()).resolves.toMatchObject({ executionStatus: 'reconciliation_required' });
  });

  it('does not pause a concurrently cancelled legacy plan after a turn loses its reply', async () => {
    const h = harness();
    const selected = h.persisted.updated_at;
    let running: string | undefined;
    h.processAssistantTurn.mockImplementationOnce(async () => {
      expect(h.persisted.steps[0].result.assistant_execution.state).toBe('running');
      running = h.persisted.updated_at;
      h.persisted.updated_at = '2026-10-02T12:00:00Z';
      h.persisted.status = 'cancelled';
      for (const step of h.persisted.steps) step.status = 'cancelled';
      throw new Error('Lost turn reply');
    });
    await expect(h.planSteps.executePlanStep(h.context, h.persisted, h.persisted.steps[0], undefined, 'legacy-lock'))
      .rejects.toThrow('Stale plan revision');
    expect(running).not.toBe(selected);
    expect(h.updateInstancePlanCore.mock.calls.map(([, options]) => options.expectedUpdatedAt)).toEqual([selected, running]);
    expect(h.persisted.status).toBe('cancelled');
    expect(h.persisted.steps.map((s: any) => s.status)).toEqual(['cancelled', 'cancelled']);
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'unchanged'])('will not dispatch on a %s running revision', async mode => {
    const h = harness();
    h.updateInstancePlanCore.mockResolvedValueOnce({ success: true, data: mode === 'missing' ? {} : { updated_at: h.persisted.updated_at } });
    await expect(h.planSteps.executePlanStep(h.context, h.persisted, h.persisted.steps[0])).rejects.toThrow('revision unacknowledged');
    expect(h.processAssistantTurn).not.toHaveBeenCalled();
    expect(h.updateInstancePlanCore).toHaveBeenCalledTimes(1);
  });

  it('uses the accepted report after earlier manual work to let the agent pause, without hard failure or a later step', async () => {
    const h = harness();
    const priorWork = { id:randomUUID(), name:'instance_history', args:{}, reply:{ success:true, data:'Inventory checked' } };
    const extraWork = { id:randomUUID(), name:'record', args:{action:'list'}, reply:{success:true, data:[]} };
    const summary = 'Source is not available.', partial = 'Saved the inventory; the other source is still unavailable.';
    h.processAssistantTurn
      .mockImplementationOnce(async (_ctx, messages) => h.result(messages, true, 'Plan ready'))
      .mockImplementationOnce(async (ctx, messages) => h.toolTurn(ctx, messages, [priorWork]))
      .mockImplementationOnce((ctx, messages) => h.reportTurn(ctx, messages, { status:'failed', summary }, [extraWork]))
      .mockImplementationOnce(async (ctx, messages) => {
        expect(ctx.executionOptions.step_id).toBe('step-1');
        expect(h.persisted.steps[0]).toMatchObject({ status:'in_progress', retry_count:1, actual_output:summary });
        for (const work of [priorWork, extraWork]) expect(messages).toContainEqual({ role:'tool', name:work.name,
          tool_call_id:work.id, content:JSON.stringify(work.reply) });
        const receipt = messages.find((m: any) => m.role === 'tool' && m.name === 'plan_result');
        expect(JSON.parse(receipt.content)).toMatchObject({ success:true, accepted:true, reported_status:'failed' });
        expect(messages.at(-1)).toMatchObject({ role:'user', content:expect.stringContaining(summary) });
        return h.reportTurn(ctx, messages, { status:'paused', summary:partial });
      });
    expect(await h.run({ executionMode: 'harness' })).toMatchObject({ success:false, execution_status:'progress_report',
      resumable:true, assistant_response:partial, plan_step_id:'step-1' });
    expect(h.persisted.status).toBe('paused');
    expect(h.persisted.steps[0]).toMatchObject({ status:'in_progress', actual_output:partial, completed_at:null,
      result:{assistant_execution:{state:'exhausted',turns:3}} });
    expect(h.persisted.steps[1].status).toBe('pending');
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(4);
    expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
  });

  describe.each(['manual start', 'legacy harness'])('%s report evidence', host => {
    it.each(['changed history', 'missing history receipt', 'missing executor receipt', 'unaccepted raw report',
      'different dispatched arguments', 'extra unconfirmed call', 'wrong id'])(
      'requires reconciliation instead of advancing on %s', async fault => {
        const h = harness(), action = randomUUID();
        h.persisted.id = randomUUID();
        h.context.instance.user_id = 'user';
        const explicitStart = host === 'manual start';
        const runStep = jest.spyOn(h.planSteps, 'executePlanStep');
        h.processAssistantTurn
          .mockImplementationOnce(async (_ctx, messages) => explicitStart ? { ...h.result(messages), requestedPlanId:h.persisted.id }
            : h.result(messages, true, 'Plan ready'))
          .mockImplementationOnce(async (ctx, messages) => h.toolTurn(ctx, messages, [
            { id:randomUUID(), name:'instance_history', args:{}, reply:{success:true,data:'Earlier observation'} },
          ]))
          .mockImplementationOnce(async (ctx, messages) => {
            const result = await h.reportTurn(ctx, messages, { status:'failed', summary:'Source unavailable' });
            const step = result.steps[0];
            if (fault === 'changed history') result.messages.find(m => m.name === 'instance_history').content = 'Not the prior observation';
            if (fault === 'missing history receipt') result.messages.pop();
            if (fault === 'missing executor receipt') step.toolResults.pop();
            if (fault === 'unaccepted raw report') {
              // The transcript and its cleaned projection cannot replace the actual native receipt.
              step.toolResults[0].result = { success:false, accepted:false };
            }
            if (fault === 'different dispatched arguments') step.toolCalls[0].args = { status:'failed', summary:'Not the captured report' };
            if (fault === 'extra unconfirmed call') step.toolCalls.push({ toolName:'record', toolCallId:randomUUID(), args:{action:'create'} });
            if (fault === 'wrong id') step.toolResults[0].toolCallId = randomUUID();
            return result;
          });
        const outcome = await h.run(explicitStart ? { executionMode:'direct', planControlSession:true, catalogUserSession:true,
          callerSource:'interactive', userMessageLogId:action } : {executionMode:'harness'});
        expect(runStep).toHaveBeenCalledTimes(2);
        await expect(runStep.mock.results[1].value).resolves.toMatchObject({ executionStatus:'reconciliation_required', isDone:false });
        expect(outcome).toMatchObject({ success:false, execution_status:'paused', code:'PLAN_RECONCILIATION_REQUIRED', resumable:false });
        expect(h.persisted.status).toBe('paused');
        expect(h.persisted.steps[0]).toMatchObject({ status:'in_progress', completed_at:null, result:{assistant_execution:{state:'running'}} });
        expect(h.persisted.steps[1].status).toBe('pending');
        expect(h.processAssistantTurn.mock.calls.map(([ctx]) => ctx.executionOptions.step_id)).toEqual([undefined, 'step-1', 'step-1']);
        expect(h.completeUserMessageStep).not.toHaveBeenCalled();
        expect(h.spawnSilentContinueStep).not.toHaveBeenCalled();
      });
  });
});
