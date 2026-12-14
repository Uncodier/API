import { InsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { checkSiteInferenceAdmission } from '@/lib/services/robot-instance/assistant-inference-admission';
import { turn } from './assistant-turn-fixture';
import { randomUUID } from 'node:crypto';
import { harness, clone } from './helpers/plan-exhaustion-runtime';
import { orphanToolPolicy, orphanStepGuard } from '../orphan-step-host';

jest.mock('@vercel/sandbox', () => ({ Sandbox: {} }));

function fixture() {
  const h = harness();
  const claim = { plan_id: randomUUID(), instance_id: randomUUID(), site_id: randomUUID(), user_id: randomUUID(), claim_id: randomUUID() };
  const token = randomUUID();
  Object.assign(h.context.executionOptions, { instance_id: claim.instance_id, user_id: claim.user_id, site_id: claim.site_id });
  Object.assign(h.context.instance, { user_id: claim.user_id });
  Object.assign(h.persisted, { id: claim.plan_id, metadata: { orphan_plan_action_id: randomUUID() } });
  let revision = 0;
  h.updateInstancePlanCore.mockImplementation(async (patch, options) => {
    expect(options).toEqual({ trustedRunner: true, expectedUpdatedAt: h.persisted.updated_at, orphanActorId: claim.user_id });
    for (const step of patch.steps) Object.assign(h.persisted.steps.find((s: any) => s.id === step.id), clone(step));
    if (patch.status) h.persisted.status = patch.status;
    h.persisted.updated_at = `revision-${++revision}`;
    return { success: true, data: { updated_at: h.persisted.updated_at } };
  });
  const run = (last: false | 'step' | 'workflow' = false) => h.planSteps.executePlanStep(h.context, { id: claim.plan_id }, { id: 'step-1' }, undefined, token, claim, last);
  return { h, claim, run, token };
}

it('consumes and CAS-saves exactly one guarded turn per invocation, then resumes only its own saved history', async () => {
  const { h, run, claim, token } = fixture();
  const receipt = {role: 'tool', content: 'Confirmed observation'};
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    expect(ctx).toMatchObject({ callerSource: 'background', executionMode: 'harness', customTools: [{name:'plan_result'}] });
    expect(ctx.recoveryScope).toBeUndefined(); expect(ctx.planControlSession).toBeUndefined();
    await orphanStepGuard(ctx)!();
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
  if (kind.includes('checkpoint') || kind === 'awaiting-input') h.persisted.steps[0].result.assistant_execution = {
    state: 'exhausted', orphan_plan_claim_id: randomUUID(), awaitingInput: kind === 'awaiting-input' };
  const execution = kind === 'legacy' ? h.planSteps.executePlanStep(h.context, h.persisted, h.persisted.steps[0]) : run();
  await expect(execution).rejects.toThrow();
  expect(h.processAssistantTurn).not.toHaveBeenCalled(); expect(h.updateInstancePlanCore).not.toHaveBeenCalled();
});

it.each(['claim', 'redis', 'cas'])('never overwrites or replays an unconfirmed effect after losing %s', async kind => {
  const { h, run } = fixture();
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    await ctx.customTools[0].execute({ status: 'completed', summary: 'Effect executed' });
    if (kind === 'claim') h.checkClaim.mockResolvedValue({data:false});
    if (kind === 'redis') h.redis.eval.mockResolvedValue(0);
    if (kind === 'cas') h.updateInstancePlanCore.mockRejectedValueOnce(new Error('CAS rejected'));
    return h.result(messages, true);
  });
  await expect(run()).rejects.toThrow();
  expect(h.persisted.steps[0].result.assistant_execution.state).toBe('running');
  await expect(run()).rejects.toThrow();
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
});

it.each(['needs_input', 'exhausted', 'failed'])('saves %s truthfully without starting the next step', async status => {
  const { h, run } = fixture();
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    if (status !== 'exhausted') await ctx.customTools[0].execute(status === 'failed' ? { status, summary:'Could not proceed' } : { status, question:'Which inventory?' });
    return h.result(messages, true, 'Plain text is not completion');
  });
  expect((await run('step')).executionStatus).toBe(status);
  expect(h.persisted.status).toBe(status === 'failed' ? 'failed' : 'paused');
  expect(h.persisted.steps[1].status).toBe('pending');
});

it.each([false,true])('saves only pre-effect history on site admission denial (resuming=%s)', async resuming => {
  const { h, run, claim } = fixture();
  if (resuming) {
    h.processAssistantTurn.mockImplementationOnce(h.doTurn);
    expect((await run()).executionStatus).toBe('checkpointed');
  }
  const history = h.persisted.steps[0].result.assistant_execution?.messages;
  const t = turn();
  t.executor.mockImplementation(async (messages, _instance, options) => {
    messages.push({ role:'assistant', content:'Never persist an in-flight mutation' });
    await checkSiteInferenceAdmission(options.executionBoundary, async () => {throw new InsufficientCreditsError('Site admission denied');});
  });
  h.processAssistantTurn.mockImplementationOnce(t.run);
  expect(await run()).toMatchObject({ executionStatus:'exhausted', creditExhausted:true, turns:0 });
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
  const action = randomUUID();
  const ctx = { ...h.context, recoveryScope: { userMessageLogId: action } } as typeof h.context;
  h.updateInstancePlanCore.mockResolvedValue({ success:true });
  h.processAssistantTurn.mockImplementationOnce(async (ctx, messages) => {
    expect(messages).toEqual(cp.messages);
    await ctx.customTools[0].execute({status:'completed',summary:'Completed after funding'});
    return h.result(messages);
  });
  expect((await h.planSteps.executePlanStep(ctx, {id:claim.plan_id}, {id:'step-1'}, action, randomUUID())).executionStatus).toBe('completed');
  expect(h.confirmedPlanControlStart).toHaveBeenCalledTimes(1);
});

it.each(['tool-denial','lookalike','result','unverified','settlement'])('keeps prior receipts and consumed evidence on %s', async kind => {
  const { h, run } = fixture();
  h.processAssistantTurn.mockImplementationOnce(h.doTurn);
  await run();
  const prior = clone(h.persisted.steps[0].result.assistant_execution.messages);
  const error = kind === 'tool-denial' ? new InsufficientCreditsError('Record operation denied') :
    Object.assign(new Error('Not admission proof'), {name:kind === 'settlement' ? 'OpenRouterBillingError' : kind === 'unverified' ? 'Error' : 'InsufficientCreditsError'});
  const t = turn();
  t.executor.mockImplementationOnce(async (_messages, _instance, options) => {
    if (kind === 'result') return {creditExhausted:true};
    if (kind === 'unverified' || kind === 'lookalike') await checkSiteInferenceAdmission(options.executionBoundary, async () => {throw error;});
    throw error;
  });
  h.processAssistantTurn.mockImplementationOnce(t.run);
  const failed = run();
  if (kind === 'result') await expect(failed).rejects.toThrow('Unproven');
  else await expect(failed).rejects.toBe(error);
  expect(h.persisted.steps[0].result.assistant_execution).toMatchObject({state:'running',messages:prior});
  await expect(run()).rejects.toThrow('uncertain');
  expect(t.executor).toHaveBeenCalledTimes(1);
});

it('fails closed on a credit checkpoint CAS error and does not replay', async () => {
  const {h,run} = fixture(); const t = turn();
  t.executor.mockImplementationOnce(async (_m,_i,opts) => {
    h.updateInstancePlanCore.mockRejectedValueOnce(new Error('Checkpoint acknowledgement lost'));
    await checkSiteInferenceAdmission(opts.executionBoundary, async () => {throw new InsufficientCreditsError('Not admitted');});
  });
  h.processAssistantTurn.mockImplementationOnce(t.run);
  await expect(run()).rejects.toThrow('credit checkpoint unconfirmed');
  expect(h.persisted.steps[0].result.assistant_execution.state).toBe('running');
  await expect(run()).rejects.toThrow('uncertain');
});

it('narrows trusted tool definitions before routing; denies destructive actions and freezes after an unconfirmed write', async () => {
  const names = ['plan_result','webSearch','skill_lookup','instance_history','record','record_category',
    'start_plan','tools','hr_admin','use_composio_tools','leads_bulk_operations','instance_plan','record_delete'];
  const check = jest.fn(async () => {});
  const execute = jest.fn(async (_args: any) => ({success: true}));
  const policy = orphanToolPolicy(check);
  const tools = policy.decorate(names.map(name => ({ name, execute, description:'', parameters:{} })));
  expect(tools.map(t => t.name)).toEqual(names.slice(0,6));
  const record = tools.find(t => t.name === 'record')!;
  expect(record.parameters.properties.action.enum).toEqual(['list','create','update']);
  for (const action of ['delete', 'bulk_create', 'bulk_update', 'bulk_delete']) {
    await expect(record.execute({ action, items:[{title:'A'}, {title:'B'}] })).rejects.toThrow('Action unavailable');
  }
  await expect(tools.at(-1)!.execute({action:'create'})).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
  await record.execute({action:'create'});
  execute.mockResolvedValueOnce({success:false});
  await record.execute({action:'update'});
  await expect(record.execute({action:'update'})).rejects.toThrow('reconciliation');
  expect(() => policy.assertConfirmed()).toThrow();
  expect(execute).toHaveBeenCalledTimes(2);
});


it('does not dispatch the second Records write after a pause between items', async () => {
  let active = true;
  const check = async () => { if (!active) throw new Error('Claim revoked'); };
  const write = jest.fn(async () => { active = false; return {success:true}; });
  const [records] = orphanToolPolicy(check).decorate([{name:'record', description:'', parameters:{}, execute:write}]);
  await records.execute({action:'create', title:'First'});
  await expect(records.execute({action:'create', title:'Second'})).rejects.toThrow('Claim revoked');
  expect(write).toHaveBeenCalledTimes(1);
});
