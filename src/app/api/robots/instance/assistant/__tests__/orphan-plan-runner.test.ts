import { InsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { checkSiteInferenceAdmission } from '@/lib/services/robot-instance/assistant-inference-admission';
import { turn } from './assistant-turn-fixture';
import { randomUUID } from 'node:crypto';
import { cancellationFixture, harness, clone } from './helpers/plan-exhaustion-runtime';
import { orphanToolPolicy, orphanStepHost } from '../orphan-step-host';

jest.mock('@vercel/sandbox', () => ({ Sandbox: {} }));
jest.mock('../workspace-tools', () => ({ createAssistantWorkspaceTools: () => [] }));

function fixture() {
  const h = harness();
  const claim = { plan_id: randomUUID(), instance_id: randomUUID(), site_id: randomUUID(), user_id: randomUUID(), claim_id: randomUUID() };
  const token = randomUUID();
  Object.assign(h.context.executionOptions, { instance_id: claim.instance_id, user_id: claim.user_id, site_id: claim.site_id });
  Object.assign(h.context.instance, { user_id: claim.user_id });
  Object.assign(h.persisted, { id: claim.plan_id, metadata: { orphan_plan_action_id: randomUUID() } });
  delete h.persisted.steps[0].result; // Only pristine steps can be enrolled.
  const write = h.updateInstancePlanCore.getMockImplementation()!;
  h.updateInstancePlanCore.mockImplementation(async (patch, options) => {
    expect(options).toEqual({ trustedRunner: true, expectedUpdatedAt: h.persisted.updated_at, orphanActorId: claim.user_id });
    return write(patch, options);
  });
  const run = (legacyFlag?: false | 'step' | 'workflow') => h.planSteps.executePlanStep(h.context, { id: claim.plan_id }, { id: 'step-1' }, undefined, token, claim, legacyFlag);
  const startManually = () => {
    // The explicit start receipt has reactivated this same plan. Do not replace
    // the persisted step or its checkpoint when switching execution hosts.
    h.persisted.status = 'in_progress';
    const action = randomUUID(), lock = randomUUID();
    const ctx = { ...h.context, recoveryScope: { userMessageLogId: action } } as typeof h.context;
    h.updateInstancePlanCore.mockImplementation(async (patch, options) => {
      expect(options).toEqual({ trustedRunner: true, expectedUpdatedAt: h.persisted.updated_at });
      return write(patch, options);
    });
    return () => h.planSteps.executePlanStep(ctx, { id: claim.plan_id }, { id: 'step-1' }, action, lock);
  };
  return { h, claim, run, token, startManually };
}

const call = (id = randomUUID()) => ({id, name:'record', args:{}});
const modelInput = { system:'', messages:[], tools:[], maxOutputTokens:1 };

it.each(['manual', 'orphan'])('preserves the complete pre-dispatch checkpoint and reports a measured overflow for %s', async host => {
  const { h, run, claim, startManually } = fixture();
  const history = [{ role: 'system', content: 'Original step rules' }, { role: 'user', content: 'Original step task' },
    { role: 'assistant', tool_calls: [{ id: 'r', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'r', content: 'Confirmed observation from a prior turn' }];
  Object.assign(h.persisted.steps[0], { status: 'in_progress', result: { assistant_execution: { state: 'exhausted', version: 1,
    resultContractVersion: 2, orphan_plan_claim_id: claim.claim_id, messages: history, turns: 42 } } });
  h.processAssistantTurn.mockImplementationOnce(async (ctx, input) => {
    expect(ctx.executionOptions).toMatchObject({ plan_id: claim.plan_id, step_id: 'step-1' });
    input[1].content = 'hydrated runtime-only value';
    return { isDone: false, planContextOverflow: true, messages: [], text: '' };
  });
  const outcome = await (host === 'manual' ? startManually()() : run());
  expect(outcome).toMatchObject({ executionStatus: 'context_overflow', isDone: false, messages: [], text: '', turns: 0 });
  expect(h.persisted.status).toBe('paused');
  expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({ state: 'exhausted', messages: history, turns: 42 });
  expect(h.persisted.steps[0].error_message).toContain('No turn was dispatched');
  expect(h.persisted.steps[1].status).toBe('pending');
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
});
function nativeRecord(policy: ReturnType<typeof orphanToolPolicy>, action: string, execute: () => Promise<any>) {
  const id = randomUUID();
  const [record] = policy.decorate([{name:'record',description:'',parameters:{},execute:async () => {
    if (action !== 'list') await policy.decorate.beforeEffect('record', {action});
    return execute();
  }}]);
  return policy.boundary.executeTool(call(id), () => record.execute({action})).then(reply => ({
    role:'tool', name:'record', tool_call_id:id, content:JSON.stringify(reply),
  }));
}

it('consumes and CAS-saves exactly one guarded turn per invocation, then resumes only its own saved history', async () => {
  const { h, run, claim, token } = fixture();
  const receipt = {role: 'tool', content: 'Confirmed observation'};
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    expect(ctx).toMatchObject({ callerSource: 'background', executionMode: 'harness', customTools: [{name:'plan_result'}] });
    expect(ctx.recoveryScope).toBeUndefined(); expect(ctx.planControlSession).toBeUndefined();
    expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({ state:'exhausted', turns:0, messages });
    await orphanStepHost(ctx)!.boundary.beforeModel(modelInput);
    return h.result([...messages, receipt]);
  }).mockImplementationOnce(async (ctx, messages) => {
    expect(messages.at(-1)).toEqual(receipt);
    await ctx.customTools[0].execute({ status: 'completed', summary: 'Observation delivered' });
    return h.result(messages);
  });
  expect((await run()).executionStatus).toBe('checkpointed');
  expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({ state:'exhausted', orphan_plan_claim_id: claim.claim_id, turns:1 });
  expect((await run()).executionStatus).toBe('completed');
  expect(h.persisted.steps[0].actual_output).toBe('Observation delivered');
  expect(h.query.eq).toHaveBeenCalledWith('user_id', claim.user_id);
  expect(h.confirmedPlanControlStart).not.toHaveBeenCalled();
  expect(h.checkClaim.mock.calls).toEqual(h.checkClaim.mock.calls.map(() => ['orphan_plan_claim_active', { p_plan_id: claim.plan_id, p_claim_id: claim.claim_id }]));
  expect(h.checkClaim.mock.calls.length).toBeGreaterThanOrEqual(8);
  expect(h.redis.eval.mock.calls.every(([script, , key, t]) => script.includes('EXPIRE') && key === `workflow_lock:plan:${claim.plan_id}` && t === token)).toBe(true);
});

it.each(['claim', 'redis', 'actor', 'foreign-checkpoint', 'awaiting-input', 'legacy'])('rejects %s before effects', async kind => {
  const { h, run } = fixture();
  if (kind === 'claim') h.checkClaim.mockResolvedValue({data: false});
  if (kind === 'redis') h.redis.eval.mockResolvedValue(0);
  if (kind === 'actor') h.context.executionOptions.user_id = randomUUID();
  if (kind.includes('checkpoint') || kind === 'awaiting-input') h.persisted.steps[0].result = { assistant_execution: {
    state: 'exhausted', orphan_plan_claim_id: randomUUID(), awaitingInput: kind === 'awaiting-input' } };
  const execution = kind === 'legacy' ? h.planSteps.executePlanStep(h.context, h.persisted, h.persisted.steps[0]) : run();
  await expect(execution).rejects.toThrow();
  expect(h.processAssistantTurn).not.toHaveBeenCalled(); expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
});

it.each(['claim', 'redis', 'cas'])('never overwrites or replays an unconfirmed effect after losing %s', async kind => {
  const { h, run } = fixture();
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    const reply = await nativeRecord(orphanStepHost(ctx)!, 'create', async () => ({success:true, data:{id:randomUUID()}}));
    if (kind === 'claim') h.checkClaim.mockResolvedValue({data:false});
    if (kind === 'redis') h.redis.eval.mockResolvedValue(0);
    if (kind === 'cas') h.updateInstancePlanCore.mockRejectedValueOnce(new Error('CAS rejected'));
    return h.result([...messages, reply]);
  });
  await expect(run()).rejects.toThrow();
  expect(h.persisted.steps[0].result.assistant_execution.state).toBe('running');
  await expect(run()).rejects.toThrow();
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
});

it.each(['needs_input', 'plain text', 'failed', 'paused'])('ignores a legacy reporting flag and saves %s without starting the next step', async status => {
  const { h, run } = fixture();
  const secret = randomUUID(), progress = 'Inventory collected; verification remains';
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    if (status === 'plain text') return h.result(messages, true, 'Plain text is not completion');
    return h.reportTurn(ctx, messages, status === 'needs_input' ? { status, question:'Which inventory?' }
      : { status, summary: `${progress}. Bearer ${secret}` });
  });
  const outcome = await run('step');
  expect(outcome).toMatchObject({ executionStatus: status === 'needs_input' ? status : 'checkpointed',
    isDone: false, turns: 1, text: status === 'needs_input' ? 'Which inventory?' : '', messages: [] });
  if (status === 'failed' || status === 'paused') {
    expect(JSON.stringify(outcome)).not.toContain(secret);
    expect(h.persisted.steps[0].actual_output).toContain(progress);
    expect(JSON.stringify(h.persisted)).not.toContain(secret);
  }
  expect(h.persisted.status).toBe(status === 'needs_input' ? 'paused' : 'in_progress');
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
  expect(h.persisted.steps[0]).toMatchObject({ status: 'in_progress', completed_at: null, result: { assistant_execution: { state: 'exhausted' } } });
  expect(h.persisted.steps[1].status).toBe('pending');
});

it.each(['answer', 'completed', 'truncated'] as const)('runs an ordinary inference with the authorized tools on saved evidence even with a legacy workflow flag: %s', async outcome => {
  const { h, run } = fixture();
  const receipt = { role: 'tool', name: 'instance_history', tool_call_id: randomUUID(), content: 'Confirmed inventory' };
  h.processAssistantTurn.mockImplementationOnce(async (_ctx, messages) => h.result([...messages, receipt]));
  expect((await run()).executionStatus).toBe('checkpointed');
  const t = turn();
  const text = 'Inventario verificado. Falta contrastar los candidatos.';
  t.getTools.mockImplementationOnce(async (...args) => args[11]([...args[3],
    {name:'instance_history', description:'Read earlier observations', parameters:{}, execute:async () => ({})}]));
  t.executor.mockImplementationOnce(async (messages, _instance, options) => {
    expect(messages).toContainEqual(receipt);
    expect(options.system_prompt).not.toContain('FINAL REPORTING TURN');
    expect(options.use_sdk_tools).toBe(false);
    expect(options.custom_tools.map((tool: any) => tool.name)).toEqual(['plan_result','instance_history']);
    await options.executionBoundary.beforeModel(modelInput);
    if (outcome === 'completed') await options.custom_tools[0].execute({ status: 'completed', summary: 'Inventory delivered.' });
    return h.result([...messages, {role:'assistant', content:text}], outcome !== 'truncated', text);
  });
  h.processAssistantTurn.mockImplementationOnce(t.run);
  const result = await run('workflow');
  expect(t.getTools).toHaveBeenCalledTimes(1);
  expect(t.executor).toHaveBeenCalledTimes(1);
  expect(h.persisted.status).toBe('in_progress');
  expect(h.persisted.steps[1].status).toBe('pending');
  if (outcome === 'completed') {
    expect(result).toMatchObject({executionStatus:'completed', isDone:true});
    expect(h.persisted.steps[0]).toMatchObject({status:'completed', actual_output:'Inventory delivered.'});
  } else {
    expect(result).toMatchObject({executionStatus:'checkpointed', isDone:false, text:'', messages:[], turns:1});
    expect(h.persisted.steps[0]).toMatchObject({status:'in_progress', completed_at:null,
      result:{assistant_execution:{state:'exhausted', turns:2, messages:expect.arrayContaining([receipt,{role:'assistant',content:text}])}}});
  }
});

it.each([false,true])('saves only pre-effect history on site admission denial (resuming=%s)', async resuming => {
  const { h, run, claim, startManually } = fixture();
  if (resuming) {
    h.processAssistantTurn.mockImplementationOnce(h.doTurn);
    expect((await run()).executionStatus).toBe('checkpointed');
  }
  const history = h.persisted.steps[0].result?.assistant_execution?.messages;
  const t = turn();
  t.executor.mockImplementation(async (messages, _instance, options) => {
    messages.push({ role:'assistant', content:'Never persist an in-flight mutation' });
    await checkSiteInferenceAdmission(options.executionBoundary, async () => {throw new InsufficientCreditsError('Site admission denied');});
  });
  h.processAssistantTurn.mockImplementationOnce(t.run);
  expect(await run()).toMatchObject({ executionStatus:'insufficient_credits', turns:0, text:'', messages:[] });
  const cp = h.persisted.steps[0].result.assistant_execution;
  expect(cp).toMatchObject({ version:1, state:'exhausted', manualResumeOnly:true, orphan_plan_claim_id:claim.claim_id,
    resultContractVersion:2, turns:resuming ? 1 : 0 });
  expect(cp.messages.length).toBeGreaterThan(0);
  if (resuming) expect(cp.messages).toEqual(history);
  expect(JSON.stringify(cp.messages)).not.toContain('in-flight mutation');
  await expect(run()).rejects.toThrow('cannot be resumed');
  expect(t.executor).toHaveBeenCalledTimes(1);
  // The DB's explicit start binding has already restored plan.status. Its
  // runner must consume the saved history, not the original pending prompt.
  const resume = startManually();
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    expect(messages).toEqual(cp.messages);
    return h.reportTurn(ctx, messages, {status:'completed',summary:'Completed after funding'});
  });
  expect((await resume()).executionStatus).toBe('completed');
  expect(h.confirmedPlanControlStart).toHaveBeenCalledTimes(1);
});

it.each(['tool-denial','lookalike','result','unverified','settlement'])('does not report unproven credit denial or discard safe read history on %s', async kind => {
  const { h, run, claim } = fixture();
  h.processAssistantTurn.mockImplementationOnce(h.doTurn);
  await run();
  const prior = clone(h.persisted.steps[0].result.assistant_execution);
  const error = kind === 'tool-denial' ? new InsufficientCreditsError('Record operation denied') :
    Object.assign(new Error('Not admission proof'), {name:kind === 'settlement' ? 'OpenRouterBillingError' : kind === 'unverified' ? 'Error' : 'InsufficientCreditsError'});
  const t = turn();
  t.executor.mockImplementationOnce(async (messages, _instance, options) => {
    messages.push({role:'assistant',content:'In-flight data, not an acknowledged observation'});
    if (kind === 'result') return {creditExhausted:true};
    if (kind === 'unverified' || kind === 'lookalike') await checkSiteInferenceAdmission(options.executionBoundary, async () => {throw error;});
    throw error;
  });
  h.processAssistantTurn.mockImplementationOnce(t.run);
  const failed = run();
  if (kind === 'unverified') await expect(failed).rejects.toBe(error);
  else await expect(failed).resolves.toMatchObject({executionStatus:'reconciliation_required'});
  expect(h.persisted.steps[0].result.assistant_execution).toEqual(kind === 'unverified' ? prior : {
    ...prior, state:'running', billingUnconfirmed:true,
  });
  if (kind !== 'unverified') {
    await expect(run()).rejects.toThrow('uncertain');
    const action = randomUUID();
    const manual = {...h.context, recoveryScope:{userMessageLogId: action}} as typeof h.context;
    await expect(h.planSteps.executePlanStep(manual, {id:claim.plan_id}, {id:'step-1'}, action, randomUUID())).rejects.toThrow('uncertain');
  }
  expect(t.executor).toHaveBeenCalledTimes(1);
});

it.each([false,true])('returns a terminal stop after billing-marker CAS failure (committed=%s)', async committed => {
  const {h,run,claim} = fixture();
  h.processAssistantTurn.mockImplementationOnce(async () => {
    const commit = h.updateInstancePlanCore.getMockImplementation()!;
    h.updateInstancePlanCore.mockImplementationOnce(async (patch, options) => {
      expect(options.expectedUpdatedAt).toBe(h.persisted.updated_at);
      expect(patch.steps[0].result.assistant_execution).toMatchObject({state:'running', billingUnconfirmed:true, orphan_plan_claim_id:claim.claim_id});
      if (committed) await commit(patch, options);
      throw new Error('Billing marker unacknowledged');
    });
    return {creditExhausted:true};
  });
  await expect(run()).resolves.toMatchObject({executionStatus:'reconciliation_required'});
  expect(h.updateInstancePlanCore).toHaveBeenCalledTimes(2);
  expect(h.persisted.steps[0].result.assistant_execution.state).toBe(committed ? 'running' : 'exhausted');
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
});

it('fails closed on a credit checkpoint CAS error and does not replay', async () => {
  const {h,run} = fixture(); const t = turn();
  t.executor.mockImplementationOnce(async (_m,_i,opts) => {
    h.updateInstancePlanCore.mockRejectedValueOnce(new Error('Checkpoint acknowledgement lost'));
    await checkSiteInferenceAdmission(opts.executionBoundary, async () => {throw new InsufficientCreditsError('Not admitted');});
  });
  h.processAssistantTurn.mockImplementationOnce(t.run);
  await expect(run()).resolves.toMatchObject({executionStatus:'reconciliation_required'});
  expect(h.persisted.steps[0].result.assistant_execution.state).toBe('exhausted');
  expect(t.executor).toHaveBeenCalledTimes(1);
});

it('narrows trusted tool definitions before routing; denies destructive actions and freezes after an unconfirmed write', async () => {
  const names = ['plan_result','webSearch','skill_lookup','instance_history','record','record_category',
    'start_plan','tools','hr_admin','use_composio_tools','leads_bulk_operations','instance_plan','record_delete'];
  const check = jest.fn(async () => {});
  const execute = jest.fn(async (_args: any) => ({success: true, data:{id:randomUUID()}}));
  const gate = jest.fn(async () => {});
  const policy = orphanToolPolicy(check, gate);
  const tools = policy.decorate(names.map(name => ({ name, description:'', parameters:{}, execute:async (args: any) => {
    if (name === 'record' && args.action !== 'list') await policy.decorate.beforeEffect('record', args);
    return execute(args);
  } })));
  expect(tools.map(t => t.name)).toEqual(names.slice(0,6));
  const record = tools.find(t => t.name === 'record')!;
  expect(record.parameters.properties.action.enum).toEqual(['list','create','update']);
  for (const action of ['delete', 'bulk_create', 'bulk_update', 'bulk_delete']) {
    await expect(record.execute({ action, items:[{title:'A'}, {title:'B'}] })).rejects.toThrow('Action unavailable');
  }
  await expect(tools.at(-1)!.execute({action:'create'})).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
  expect(gate).not.toHaveBeenCalled();
  await policy.boundary.executeTool(call(), () => record.execute({action:'create'}));
  execute.mockRejectedValueOnce(new Error('Unconfirmed response'));
  await expect(policy.boundary.executeTool(call(), () => record.execute({action:'update'}))).rejects.toThrow();
  await expect(record.execute({action:'update'})).rejects.toThrow('reconciliation');
  expect(() => policy.assertConfirmed()).toThrow();
  expect(execute).toHaveBeenCalledTimes(2);
});


it('does not dispatch the second Records write after a pause between items', async () => {
  let active = true;
  const check = async () => { if (!active) throw new Error('Claim revoked'); };
  const write = jest.fn(async () => { active = false; return {success:true, data:{id:randomUUID()}}; });
  const policy = orphanToolPolicy(check, async () => {});
  const [records] = policy.decorate([{name:'record', description:'', parameters:{}, execute:async args => { await policy.decorate.beforeEffect('record', args); return write(); }}]);
  await policy.boundary.executeTool(call(), () => records.execute({action:'create', title:'First'}));
  await expect(records.execute({action:'create', title:'Second'})).rejects.toThrow('Claim revoked');
  expect(write).toHaveBeenCalledTimes(1);
});

it.each(['create','update'])('moves only a %s through the acknowledged gate, then saves its actual observation', async action => {
  const { h, run, claim } = fixture();
  const read = {role:'tool',content:'Earlier observed value'};
  h.processAssistantTurn.mockImplementationOnce(async (_ctx, messages) => h.result([...messages, read]));
  await run();
  const prior = clone(h.persisted.steps[0].result.assistant_execution);
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    const policy = orphanStepHost(ctx)!;
    expect(h.persisted.steps[0].result.assistant_execution).toEqual(prior);
    const reply = await nativeRecord(policy, action, async () => {
      expect(h.persisted.steps[0].result.assistant_execution).toEqual({...prior, state:'running', effectGateId:expect.any(String)});
      return {success:true, data:{id:randomUUID()}};
    });
    expect(h.persisted.steps[0].result.assistant_execution.state).toBe('running');
    return h.result([...messages,reply]);
  });
  await expect(run()).resolves.toMatchObject({executionStatus:'checkpointed'});
  expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({state:'exhausted', turns:2, orphan_plan_claim_id:claim.claim_id});
  expect(h.persisted.steps[0].result.assistant_execution.messages.at(-1).name).toBe('record');
});

it.each(['read-failure','gate-rejected','gate-read-unavailable'])('does not dispatch a write and preserves authoritative state on %s', async kind => {
  const {h,run} = fixture(); const write = jest.fn();
  h.processAssistantTurn.mockImplementationOnce(async (ctx,messages) => {
    const policy = orphanStepHost(ctx)!;
    const cp = h.persisted.steps[0].result.assistant_execution;
    expect(cp).toMatchObject({state:'exhausted', messages, turns:0});
    if (kind === 'read-failure') return nativeRecord(policy, 'list', async () => { throw new Error('Read failed'); });
    const commit = h.updateInstancePlanCore.getMockImplementation()!;
    h.updateInstancePlanCore.mockImplementationOnce(async (...args) => {
      if (kind === 'gate-read-unavailable') {
        await commit(...args);
        h.single.mockResolvedValueOnce({error:{message:'Read unavailable'}});
      }
      return {success:true}; // Missing acknowledgement, possibly after commit
    });
    return nativeRecord(policy, 'create', write);
  });
  if (kind === 'read-failure') await expect(run()).rejects.toThrow();
  else await expect(run()).resolves.toMatchObject({executionStatus:'reconciliation_required'});
  expect(write).not.toHaveBeenCalled();
  const state = h.persisted.steps[0].result.assistant_execution.state;
  expect(state).toBe(kind === 'gate-read-unavailable' ? 'running' : 'exhausted');
  if (state === 'running') await expect(run()).rejects.toThrow('uncertain');
});

it.each(['exact', 'different gate', 'changed history', 'duplicate step', 'same revision', 'lost claim', 'lost lock'])
('reads back a lost pre-dispatch CAS reply, never repeating the model decision: %s', async kind => {
  const { h, claim, run } = fixture();
  const write = jest.fn(async () => ({success:true, data:{id:randomUUID()}}));
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    const commit = h.updateInstancePlanCore.getMockImplementation()!;
    h.updateInstancePlanCore.mockImplementationOnce(async (patch, options) => {
      await commit(patch, options);
      h.single.mockImplementationOnce(async () => {
        const data = clone(h.persisted), step = data.steps[0];
        const cp = step.result.assistant_execution;
        if (kind === 'different gate') cp.effectGateId = randomUUID();
        if (kind === 'changed history') cp.messages.push({role:'assistant',content:'Different'});
        if (kind === 'duplicate step') data.steps.push(step);
        if (kind === 'same revision') data.updated_at = options.expectedUpdatedAt;
        if (kind === 'lost claim') h.checkClaim.mockResolvedValue({data:false});
        if (kind === 'lost lock') h.redis.eval.mockResolvedValue(0);
        return {data};
      });
      throw new Error('Gate reply lost after commit');
    });
    const reply = await nativeRecord(orphanStepHost(ctx)!, 'create', write);
    return h.result([...messages, reply]);
  });
  const exact = kind === 'exact';
  expect((await run()).executionStatus).toBe(exact ? 'checkpointed' : 'reconciliation_required');
  expect(h.single).toHaveBeenCalledTimes(1);
  expect(h.query.eq.mock.calls.slice(-5)).toEqual([['id',claim.plan_id], ['site_id',claim.site_id], ['instance_id',claim.instance_id],
    ['user_id',claim.user_id], ['status','in_progress']]);
  expect(h.updateInstancePlanCore).toHaveBeenCalledTimes(exact ? 3 : 2); // start, gate, optional normal checkpoint
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(exact ? 1 : 0);
  expect(h.persisted.steps[0].result.assistant_execution.state).toBe(exact ? 'exhausted' : 'running');
});

it.each(['missing-history','lost-reply','late-credit-denial','late-credit-result'])('never releases a potential write on %s', async kind => {
  const {h,run} = fixture(); const t = turn();
  const effect = jest.fn(async () => ({success:true, data:{id:randomUUID()}}));
  t.getTools.mockImplementationOnce(async (...args) => args[11]([{name:'record', description:'',parameters:{},execute:async (input: any) => { await args[11].beforeEffect('record', input); return effect(); }}]));
  t.executor.mockImplementationOnce(async (messages, _instance, opts) => {
    await opts.executionBoundary.executeTool(call(), () => opts.custom_tools[0].execute({action:'update'}));
    if (kind === 'late-credit-result') return {creditExhausted:true};
    if (kind === 'late-credit-denial') await checkSiteInferenceAdmission(opts.executionBoundary, async () => {throw new InsufficientCreditsError('Not admitted');});
    return h.result(kind === 'missing-history' ? [] : messages);
  });
  h.processAssistantTurn.mockImplementationOnce(t.run);
  if (kind === 'late-credit-result') await expect(run()).resolves.toMatchObject({executionStatus:'reconciliation_required'});
  else await expect(run()).rejects.toThrow();
  expect(effect).toHaveBeenCalledTimes(1);
  expect(h.updateInstancePlanCore).toHaveBeenCalledTimes(2); // Start + write gate only.
  expect(h.persisted.steps[0].result.assistant_execution.billingUnconfirmed).toBeUndefined();
  expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({state:'running',turns:0});
  await expect(run()).rejects.toThrow('uncertain');
});

it('does not let a delayed read attempt dispatch after a newer attempt advanced the revision', async () => {
  const {h,run} = fixture(); const write = jest.fn();
  let entered!: () => void;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  h.processAssistantTurn.mockImplementationOnce(async ctx => {
    entered(); await resume;
    return nativeRecord(orphanStepHost(ctx)!, 'create', write);
  }).mockImplementationOnce(async (_ctx, messages) => h.result([...messages, {role:'assistant',content:'Read complete'}]));
  const stale = run(); await waiting;
  try { await expect(run()).resolves.toMatchObject({executionStatus:'checkpointed'}); }
  finally { release(); }
  await expect(stale).resolves.toMatchObject({executionStatus:'reconciliation_required'}); // Stale CAS; no second model call.
  expect(write).not.toHaveBeenCalled();
  expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({state:'exhausted',turns:1});
});

function recordTurn(h: ReturnType<typeof harness>, write: () => Promise<any>) {
  return async (ctx: any, messages: any[]) => {
    const receipt = await nativeRecord(orphanStepHost(ctx)!, 'create', write);
    return h.toolTurn(ctx, messages, [{ id: receipt.tool_call_id, name: 'record', args: { action:'create' }, reply: JSON.parse(receipt.content) }]);
  };
}

it.each(['failed', 'paused'])('continues the %s step with its actual receipt and bounded report, then hands the result to the next step', async status => {
  const {h,run,claim,token} = fixture(), id = randomUUID(), secret = randomUUID();
  const write = jest.fn(async () => ({success:true,data:{id}}));
  h.processAssistantTurn.mockImplementationOnce(recordTurn(h, write));
  expect((await run()).executionStatus).toBe('checkpointed');
  h.processAssistantTurn.mockImplementationOnce((ctx, messages) => h.reportTurn(ctx, messages,
    { status, summary:`Need review\nBearer ${secret}\u0000 ${'a'.repeat(4500)}` }));
  const partial = await run();
  expect(partial.executionStatus).toBe('checkpointed');
  expect(JSON.stringify(partial)).not.toContain(secret);
  const saved = h.persisted.steps[0];
  expect(saved).toMatchObject({status:'in_progress',retry_count:status === 'failed' ? 1 : 0,completed_at:null});
  const prior = clone(saved.result.assistant_execution.messages);
  expect(JSON.stringify(saved)).not.toContain(secret);
  expect(saved.actual_output).toHaveLength(2000);
  expect(prior.at(-1)).toMatchObject({role:'user'});
  expect(prior.at(-1).content).toContain(id);
  expect(prior.at(-1).content).toMatch(/decide/i);
  expect(prior.at(-2).name).toBe('plan_result');
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    expect(messages).toEqual(prior); expect(ctx.systemPrompt).not.toContain('Need review');
    return recordTurn(h, write)(ctx, messages);
  }).mockImplementationOnce(async (ctx, messages) => {
    expect(JSON.parse(messages.at(-1).content).orphan_effect_receipt.reused).toBe(true);
    return h.reportTurn(ctx, messages, {status:'completed',summary:'Verified inventory. ' + 'row;'.repeat(1100) + 'Final candidate'});
  });
  expect((await run()).executionStatus).toBe('checkpointed');
  expect((await run()).executionStatus).toBe('completed'); expect(write).toHaveBeenCalledTimes(1);
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    const evidence = messages.at(-1);
    expect(evidence).toMatchObject({role:'user'});
    for (const value of ['Prior completed steps', 'Verified inventory', id, 'Final candidate', 'history in pages']) expect(evidence.content).toContain(value);
    expect(evidence.content).not.toContain('"output_is_preview":true');
    expect(ctx.systemPrompt).not.toContain(id);
    return h.reportTurn(ctx, messages, {status:'completed',summary:'Review delivered'});
  });
  expect((await h.planSteps.executePlanStep(h.context, {id:claim.plan_id}, {id:'step-2'}, undefined, token, claim)).executionStatus).toBe('completed');
});

it('counts failed reports as telemetry, not a stop condition for the orphan runner', async () => {
  const {h,run} = fixture();
  h.processAssistantTurn.mockImplementation((ctx, messages) => h.reportTurn(ctx, messages, { status:'failed', summary:'Source unavailable' }));
  for (let count = 1; count <= 4; count++) {
    expect((await run()).executionStatus).toBe('checkpointed');
    expect(h.persisted.status).toBe('in_progress');
    expect(h.persisted.steps[0]).toMatchObject({status:'in_progress', retry_count:count, actual_output:'Source unavailable',
      completed_at:null, result:{assistant_execution:{turns:count}}});
  }
  expect(h.persisted.steps[1].status).toBe('pending');
});

it.each([['turn_interrupted','interrupted'],['execution_boundary','execution boundary'],['provider_unavailable','provider'],
  ['checkpoint_unavailable','checkpoint']] as const)('grounds %s feedback in the last acknowledged history', async (failure, expected) => {
  const {h,run,claim,token} = fixture();
  h.processAssistantTurn.mockImplementationOnce(async (_ctx, messages) => h.result([...messages,{role:'assistant',content:'Scoped output for retry'}]));
  await run();
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    const {content} = messages.at(-1);
    for (const text of [expected, 'Scoped output for retry', 'Attempt: 2', 'RECOVERY PLAN']) expect(content).toContain(text);
    expect(ctx.systemPrompt).not.toContain('Scoped output for retry'); return h.result(messages);
  });
  expect((await h.planSteps.executePlanStep(h.context,{id:claim.plan_id},{id:'step-1'},undefined,token,claim,false,{failure,retryCount:1})).executionStatus).toBe('checkpointed');
});

it.each([{ billingUnconfirmed:true }, { inFlight:true }, { uncertainToolEffect:true }, { effectGateId:randomUUID() }])(
  'an explicit start cannot resume a checkpoint with an uncertain operation: %j', async marker => {
    const { h, run, startManually } = fixture();
    h.processAssistantTurn.mockImplementationOnce(h.doTurn);
    expect((await run()).executionStatus).toBe('checkpointed');
    Object.assign(h.persisted.steps[0].result.assistant_execution, marker);
    const saved = clone(h.persisted.steps);
    h.updateInstancePlanCore.mockClear();
    const resume = startManually();
    await expect(resume()).rejects.toThrow('uncertain effects');
    expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
    expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
    expect(h.persisted.steps).toEqual(saved);
  });

it.each(['completed', 'needs_input', 'paused'])('manually resumes the saved orphan work through repeated reports, then honors %s', async status => {
  const { h, run, claim, startManually } = fixture();
  const id = randomUUID(), write = jest.fn(async () => ({success:true, data:{id}}));
  h.processAssistantTurn.mockImplementationOnce(recordTurn(h, write));
  expect((await run()).executionStatus).toBe('checkpointed');
  const observation = clone(h.persisted.steps[0].result.assistant_execution.messages.at(-1));
  h.processAssistantTurn.mockImplementationOnce((ctx, messages) => h.reportTurn(ctx, messages, { status:'failed', summary:'Review remains.' }));
  expect((await run('step')).executionStatus).toBe('checkpointed');
  const step = h.persisted.steps[0];
  expect(step.result.assistant_execution).toMatchObject({ orphan_plan_claim_id:claim.claim_id, state:'exhausted', turns:2 });
  expect(h.persisted.status).toBe('in_progress');

  // A user pause, not an arbitrary turn count, can end the scheduler's claim.
  h.persisted.status = 'paused';
  const resume = startManually();
  for (let attempt = 1; attempt <= 3; attempt++) {
    const history = clone(step.result.assistant_execution.messages), summary = `Remaining limitation ${attempt}`;
    h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
      expect(messages).toEqual(history);
      expect(messages).toContainEqual(observation);
      expect(step.result.assistant_execution.state).toBe('running');
      return h.reportTurn(ctx, messages, { status:'failed', summary });
    });
    expect((await resume()).executionStatus).toBe('checkpointed');
    expect(step).toMatchObject({ status:'in_progress', retry_count:attempt + 1, completed_at:null, actual_output:summary });
    expect(step.result.assistant_execution.messages.at(-1)).toMatchObject({ role:'user', content:expect.stringContaining(summary) });
    expect(h.persisted.status).toBe('in_progress');
  }

  const summary = 'Verified the available inventory.', question = 'Which warehouse remains to be checked?';
  h.processAssistantTurn.mockImplementationOnce((ctx, messages) => h.reportTurn(ctx, messages,
    status === 'needs_input' ? { status, question } : { status, summary }));
  const decision = await resume();
  expect(decision).toMatchObject({ executionStatus:status === 'paused' ? 'checkpointed' : status,
    isDone:status === 'completed', text:status === 'needs_input' ? question : status === 'paused' ? '' : summary });
  if (status === 'completed') {
    expect(step).toMatchObject({ status:'completed', actual_output:summary, result:{assistant_execution:null} });
  } else {
    expect(step).toMatchObject({ status:'in_progress', completed_at:null, result:{assistant_execution:{ state:'exhausted',
      messages:expect.arrayContaining([observation]), ...(status === 'needs_input' && {awaitingInput:true}) }} });
    if (status === 'paused') expect(h.persisted.status).toBe('in_progress');
  }
  expect(h.persisted.steps[1].status).toBe('pending');
  expect(h.confirmedPlanControlStart).toHaveBeenCalledTimes(4);
  expect(write).toHaveBeenCalledTimes(1);
});

it('never uses a failed report to release a write whose receipt was dropped', async () => {
  const {h,run} = fixture(); const write = jest.fn(async () => ({success:true, data:{id:randomUUID()}}));
  h.processAssistantTurn.mockImplementationOnce(async (ctx,messages) => {
    await nativeRecord(orphanStepHost(ctx)!, 'create', write);
    return h.reportTurn(ctx, messages, { status:'failed', summary:'The record probably exists' });
  });
  await expect(run()).rejects.toThrow();
  expect(h.persisted.steps[0].result.assistant_execution.state).toBe('running');
  expect(h.persisted.steps[0].retry_count).toBeUndefined();
  await expect(run()).rejects.toThrow('uncertain');
  expect(write).toHaveBeenCalledTimes(1);
});

const missingWitness = ['beforeModel', 'onModelMessage', 'executeTool', 'afterTurn', 'report receipt'] as const;
it.each(['approved', 'denied', 'lost', ...missingWitness] as const)('settles only a witnessed native stop bound to the exact orphan claim: %s', async mode => {
  const {h,actor,run,claim,rpc,reportArgs,detail} = cancellationFixture(true, mode);
  const label = 'The only authorized source no longer exists.';
  reportArgs.summary = label;
  const incomplete = mode !== 'approved' && mode !== 'denied' && mode !== 'lost';
  if (incomplete) {
    // Execute the same report, withholding just one part of the host witness.
    // Neither a valid-looking transcript nor the captured intent can substitute for it.
    const transport = actor.executor.getMockImplementation()!;
    actor.executor.mockImplementationOnce((messages, instance, opts) => {
      const boundary = { ...opts.executionBoundary };
      if (mode === 'report receipt') boundary.executeTool = (call: any, dispatch: () => Promise<unknown>) =>
        opts.executionBoundary.executeTool(call, async () => { await dispatch(); return {}; });
      else if (mode === 'executeTool') boundary.executeTool = (_call: unknown, dispatch: () => Promise<unknown>) => dispatch();
      else boundary[mode] = async () => {};
      return transport(messages, instance, {...opts, executionBoundary:boundary});
    });
  }
  const decision = await run();
  expect(decision).toMatchObject({ isDone:false, messages:[], steps:[], executionStatus:mode === 'approved' ? 'cancelled' : mode === 'denied' ? 'cancellation_denied' :
    mode === 'lost' ? 'cancellation_unconfirmed' : 'cancellation_paused' });
  const write = h.updateInstancePlanCore.mock.results[0];
  if (write?.type !== 'return') throw new Error('Expected a returned start checkpoint');
  const start = await write.value;
  expect(rpc.mock.calls).toEqual(incomplete ? [] : [['cancel_assistant_plan_execution_v2', {
    p_plan_id:claim.plan_id, p_site_id:claim.site_id, p_instance_id:claim.instance_id, p_user_id:claim.user_id,
    p_claim_id:claim.claim_id, p_action_id:null, p_step_id:'step-1', p_expected_updated_at:start.data.updated_at,
  }]]);
  const paused = mode === 'denied' || incomplete;
  expect(h.updateInstancePlanCore).toHaveBeenCalledTimes(paused ? 2 : 1);
  if (paused) {
    expect(h.persisted.status).toBe('paused');
    expect(h.updateInstancePlanCore.mock.calls[1]).toEqual([{plan_id:claim.plan_id, site_id:claim.site_id, instance_id:claim.instance_id, status:'paused'},
      {expectedUpdatedAt:start.data.updated_at, trustedRunner:true, orphanActorId:claim.user_id}]);
  }
  expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({state:'exhausted', turns:0, orphan_plan_claim_id:claim.claim_id});
  for (const value of [label, detail]) expect(JSON.stringify([rpc.mock.calls, decision, h.updateInstancePlanCore.mock.calls])).not.toContain(value);
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
});

it('a saved Records receipt supports continuation, not permission to cancel on the next orphan turn', async () => {
  const { h, run, rpc, detail } = cancellationFixture(true);
  const write = jest.fn(async () => ({success:true, data:{id:randomUUID()}}));
  h.processAssistantTurn.mockImplementationOnce(recordTurn(h, write));
  expect((await run()).executionStatus).toBe('checkpointed');
  const saved = clone(h.persisted.steps[0].result.assistant_execution);
  expect(saved.messages.at(-1).name).toBe('record');
  h.updateInstancePlanCore.mockClear();
  expect(await run()).toMatchObject({executionStatus:'cancellation_unconfirmed', isDone:false, text:'', messages:[]});
  expect(h.persisted.steps[0].result.assistant_execution).toEqual(saved);
  expect(h.persisted.steps[1].status).toBe('pending');
  expect(h.updateInstancePlanCore).toHaveBeenCalledTimes(1); // pre-dispatch checkpoint, no stop transcript or fallback
  expect(JSON.stringify(h.updateInstancePlanCore.mock.calls)).not.toContain(detail);
  expect(rpc).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(1);
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(2);
});

it('does not send an unrecognized host diagnostic to inference', async () => {
  const {h,claim,token} = fixture();
  await expect(h.planSteps.executePlanStep(h.context,{id:claim.plan_id},{id:'step-1'},undefined,token,claim,false,
    {failure:randomUUID(),retryCount:1} as any)).rejects.toThrow('Invalid orphan retry context');
  expect(h.processAssistantTurn).not.toHaveBeenCalled(); expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
});
