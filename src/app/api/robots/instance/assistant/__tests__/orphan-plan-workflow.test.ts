import { randomUUID } from 'node:crypto';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import * as scope from '@/app/api/cron/orphan-plans/scope';

const base = 'src/app/api/cron/orphan-plans';
function fixture() {
  const claim = {plan_id:randomUUID(), instance_id:randomUUID(), site_id:randomUUID(), user_id:randomUUID(), claim_id:randomUUID()};
  const token = randomUUID();
  let claimed = false;
  const rpc = jest.fn(async (name: string, params: any): Promise<any> => {
    if (name === 'pause_orphan_plan') return {data:true};
    expect([name, params]).toEqual(['claim_ready_orphan_plan', {p_plan_id:claim.plan_id}]);
    const data = claimed ? null : claim; claimed = true;
    return {data};
  });
  const plan = {title:'Research', instructions:'Compile a report', updated_at:'revision', steps:[
    {id:'b', order:2, status:'pending'}, {id:'a', order:1, status:'pending'}]};
  const query: any = {single: async () => ({data:plan})};
  query.select = jest.fn(() => query); query.eq = jest.fn(() => query);
  const context = {instance: {user_id:claim.user_id}};
  const check = jest.fn(async () => {});
  const prepare = jest.fn(async (..._args:any[]) => context);
  const execute = jest.fn(async (..._args:any[]): Promise<any> => ({ executionStatus:'completed' }));
  const release = jest.fn(async (..._args:any[]) => true);
  const acquire = jest.fn(async (_id:string): Promise<any> => ({state:'acquired', token}));
  const routing = {siteId:claim.site_id, payer:'platform'};
  const steps = loadRuntimeModule<typeof import('@/app/api/cron/orphan-plans/steps')>(`${base}/steps.ts`, {
    './scope': scope, '@/lib/database/supabase-client': {supabaseAdmin:{rpc, from:() => query}},
    '@/app/api/robots/instance/assistant/assistant-context': {prepareAssistantContext:prepare},
    '@/app/api/robots/instance/assistant/orphan-step-guard': {assertOrphanActive:check},
    '@/lib/services/workflow-robot/plan-routing': {getPlanRouting:async () => routing},
    '@/app/api/robots/instance/assistant/plan-steps': {executePlanStep:execute},
  });
  const flow = loadRuntimeModule<typeof import('@/app/api/cron/orphan-plans/workflow')>(`${base}/workflow.ts`, {
    './steps':steps, './scope':scope,
    '@/app/api/robots/instance/assistant/plan-steps': {acquirePlanExecutionLockStep:acquire, releasePlanExecutionLockStep:release},
  });
  return {claim, token, plan, query, context, check, prepare, execute, release, acquire, rpc, routing, steps,
    run: () => flow.runOrphanPlan(claim.plan_id)};
}

it('locks before one-shot claim and orders the exact actor-owned steps; ambiguous duplicate starts cannot execute twice', async () => {
  const f = fixture();
  f.execute.mockResolvedValueOnce({executionStatus:'checkpointed'});
  expect(await f.run()).toBe('completed'); expect(await f.run()).toBe('not_claimed');
  expect(f.prepare).toHaveBeenCalledTimes(1);
  expect(f.prepare.mock.calls[0].slice(0,6)).toEqual([f.claim.instance_id, 'Research\nCompile a report', f.claim.site_id, f.claim.user_id, [], false]);
  expect(f.prepare.mock.calls[0].slice(-3)).toEqual(['harness', f.routing, f.claim.plan_id]);
  expect(f.query.eq.mock.calls).toEqual([['id',f.claim.plan_id], ['instance_id',f.claim.instance_id], ['site_id',f.claim.site_id], ['user_id',f.claim.user_id], ['status','in_progress']]);
  expect(f.execute.mock.calls).toEqual(['a','a','b'].map(id=>[f.context, {id:f.claim.plan_id}, {id}, undefined, f.token, f.claim, false]));
  expect(f.acquire.mock.invocationCallOrder[0]).toBeLessThan(f.rpc.mock.invocationCallOrder[0]);
  expect(f.release.mock.calls).toEqual(Array(2).fill([f.claim.plan_id,f.token]));
});

it.each(['unavailable','contended'])('preserves eligibility if the shared lock is %s',async state=> {
  const f = fixture(); f.acquire.mockResolvedValue({state}); expect(await f.run()).toBe(state);
  expect(f.rpc).not.toHaveBeenCalled(); expect(f.execute).not.toHaveBeenCalled(); expect(f.release).not.toHaveBeenCalled();
});

it.each(['wrong-plan','wrong-actor','missing-ack','lost-claim','turn-error'])('stops and releases on %s; never substitutes another target or requeues',async reason=> {
  const f = fixture();
  if (reason==='wrong-plan') f.rpc.mockResolvedValue({data:{...f.claim,plan_id:randomUUID()}});
  if (reason==='wrong-actor') f.rpc.mockResolvedValue({data:{...f.claim,user_id:null}});
  if (reason==='missing-ack') f.rpc.mockRejectedValue(new Error('unknown'));
  if (reason==='lost-claim') f.check.mockRejectedValue(new Error('revoked'));
  if (reason==='turn-error') f.execute.mockRejectedValue(new Error('effect unknown'));
  await expect(f.run()).rejects.toThrow();
  expect(f.execute).toHaveBeenCalledTimes(reason === 'turn-error' ? 1 : 0);
  if (reason === 'lost-claim' || reason === 'turn-error') {
    expect(f.rpc.mock.calls[1]).toEqual(['pause_orphan_plan', { p_plan_id:f.claim.plan_id, p_claim_id:f.claim.claim_id,
      p_reason:reason === 'turn-error' ? 'reconciliation_required' : 'interrupted' }]);
  } else expect(f.rpc).toHaveBeenCalledTimes(1);
  expect(f.release).toHaveBeenCalledWith(f.claim.plan_id,f.token);
  expect(f.steps.claimOrphan.maxRetries).toBe(0); expect(f.steps.orphanTurn.maxRetries).toBe(0);
  expect(f.steps.prepareOrphan.maxRetries).toBe(0); expect(f.steps.pauseOrphan.maxRetries).toBe(3);
});

it.each(['needs_input','failed','deferred','exhausted'])('does not proceed past %s',async executionStatus => {
  const f=fixture(); f.execute.mockResolvedValue({executionStatus}); expect(await f.run()).toBe(executionStatus);
  expect(f.execute).toHaveBeenCalledTimes(1); expect(f.release).toHaveBeenCalledTimes(1);
});

it.each(['step','workflow'])('enforces the %s turn limit',async which => {
  const f=fixture();
  if(which==='step') f.execute.mockResolvedValue({executionStatus:'checkpointed'});
  else f.plan.steps=Array.from({length:51},(_,order)=>({id:`step_${order}`,order,status:'pending'}));
  expect(await f.run()).toBe('exhausted'); expect(f.execute).toHaveBeenCalledTimes(which==='step'?10:50);
  expect(f.execute.mock.calls.at(-1)?.at(-1)).toBe(which);
});


it.each(['insufficient_credits','deferred'] as const)('reports %s only with scoped stop acknowledgement', async status => {
  for (const active of [true,false]) {
    const f = fixture();
    f.execute.mockResolvedValue(status === 'insufficient_credits' ? {executionStatus:'exhausted', creditExhausted:true} : {executionStatus:status});
    f.rpc.mockResolvedValueOnce({data:f.claim}).mockResolvedValueOnce({data:active});
    expect(await f.run()).toBe(active ? status : 'claim_inactive');
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.rpc.mock.calls[1]).toEqual(['pause_orphan_plan', {p_plan_id:f.claim.plan_id, p_claim_id:f.claim.claim_id,
      p_reason:status === 'deferred' ? 'interrupted' : status}]);
  }
});

it('preserves the execution error even when both finalizers fail', async () => {
  const f = fixture(); const original = new Error('Uncertain effect');
  f.execute.mockRejectedValue(original);
  f.rpc.mockResolvedValueOnce({data:f.claim}).mockResolvedValueOnce({error:{message:'contention'}});
  f.release.mockRejectedValue(new Error('Release unavailable'));
  await expect(f.run()).rejects.toBe(original);
  expect(f.execute).toHaveBeenCalledTimes(1); expect(f.rpc).toHaveBeenCalledTimes(2);
});

it('never reports success on a malformed stop acknowledgement, nor replays the turn or pause in a catch', async () => {
  const f = fixture();
  f.execute.mockResolvedValue({executionStatus:'deferred'});
  f.rpc.mockResolvedValueOnce({data:f.claim}).mockResolvedValueOnce({data:null});
  await expect(f.run()).rejects.toThrow('pause unconfirmed');
  expect(f.execute).toHaveBeenCalledTimes(1); expect(f.rpc).toHaveBeenCalledTimes(2);
});

it('reconciles an unrecognized turn result rather than acknowledging a terminal state', async () => {
  const f = fixture(); f.execute.mockResolvedValue({});
  await expect(f.run()).rejects.toThrow('Unrecognized');
  expect(f.rpc.mock.calls[1]).toEqual(['pause_orphan_plan', {p_plan_id:f.claim.plan_id, p_claim_id:f.claim.claim_id, p_reason:'reconciliation_required'}]);
  expect(f.execute).toHaveBeenCalledTimes(1);
});
