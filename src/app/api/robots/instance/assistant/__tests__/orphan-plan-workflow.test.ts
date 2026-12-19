import { randomUUID } from 'node:crypto';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import { cancellationFixture, harness } from './helpers/plan-exhaustion-runtime';
import { AssistantExecutionBoundaryError } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { CustomerRoutingError } from '@/lib/services/ai/customer-routing';
import { orphanTurnFailure } from '@/app/api/cron/orphan-plans/turn-failure';
import * as scope from '@/app/api/cron/orphan-plans/scope';

jest.mock('../workspace-tools', () => ({ createAssistantWorkspaceTools: () => [] }));

const base = 'src/app/api/cron/orphan-plans';
function fixture(claim: scope.OrphanClaim = {plan_id:randomUUID(), instance_id:randomUUID(), site_id:randomUUID(), user_id:randomUUID(), claim_id:randomUUID()}) {
  const token = randomUUID();
  let claimed = false;
  const rpc = jest.fn(async (name: string, params: any): Promise<any> => {
    if (name === 'read_orphan_plan_completion' || name === 'read_orphan_plan_cancellation') return {data:false};
    if (name === 'pause_orphan_plan') return {data:true};
    if (name === 'defer_orphan_read') return {data:false};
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
    './turn-failure': {orphanTurnFailure}, './scope': scope, '@/lib/database/supabase-client': {supabaseAdmin:{rpc, from:() => query}},
    '@/app/api/robots/instance/assistant/assistant-context': {prepareAssistantContext:prepare},
    '@/app/api/robots/instance/assistant/orphan-step-guard': {assertOrphanActive:check},
    '@/lib/services/workflow-robot/plan-routing': {getPlanRouting:async () => routing},
    '@/app/api/robots/instance/assistant/plan-steps': {executePlanStep:execute},
  });
  const delay = jest.fn(async (_ms: number) => {});
  const recovery = loadRuntimeModule<typeof import('@/app/api/cron/orphan-plans/turn-recovery')>(`${base}/turn-recovery.ts`, {
    './scope':scope, '@/lib/database/supabase-client': {supabaseAdmin:{rpc, from:() => query}},
    '@/app/api/robots/instance/assistant/orphan-step-guard': {assertOrphanActive:check},
  });
  const deliverTurn = jest.fn(steps.orphanTurn);
  const flow = loadRuntimeModule<typeof import('@/app/api/cron/orphan-plans/workflow')>(`${base}/workflow.ts`, {
    './steps':{...steps, orphanTurn:deliverTurn}, './scope':scope, './turn-recovery':recovery, workflow:{ sleep:delay },
    '@/app/api/robots/instance/assistant/plan-steps': {acquirePlanExecutionLockStep:acquire, releasePlanExecutionLockStep:release},
  });
  return {claim, token, delay, plan, query, context, check, prepare, execute, release, acquire, rpc, routing, steps, deliverTurn,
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
  expect(f.execute.mock.calls).toEqual(['a','a','b'].map(id=>[f.context, {id:f.claim.plan_id}, {id}, undefined, f.token, f.claim, undefined, undefined]));
  expect(f.acquire.mock.invocationCallOrder[0]).toBeLessThan(f.rpc.mock.invocationCallOrder[0]);
  expect(f.release.mock.calls).toEqual(Array(2).fill([f.claim.plan_id,f.token]));
});

it.each(['cancelled','cancellation_denied','cancellation_paused','unconfirmed','confirmed after lost ack'] as const)('stops on %s without a follow-up mutation', async kind => {
  const f = fixture();
  if (kind === 'cancelled' || kind === 'cancellation_denied' || kind === 'cancellation_paused') f.execute.mockResolvedValueOnce({executionStatus:kind});
  else {
    f.execute.mockResolvedValueOnce({executionStatus:'cancellation_unconfirmed'});
    const impl = f.rpc.getMockImplementation()!;
    f.rpc.mockImplementation(async (name,args) => name === 'read_orphan_plan_cancellation'
      ? {data:kind === 'confirmed after lost ack'} : impl(name,args));
  }
  expect(await f.run()).toBe(kind === 'unconfirmed' ? 'reconciliation_required' : kind === 'confirmed after lost ack' ? 'cancelled' : kind);
  expect(f.deliverTurn).toHaveBeenCalledTimes(1);
  expect(f.rpc.mock.calls.some(([name]) => name === 'pause_orphan_plan')).toBe(false);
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
  if (reason==='turn-error') {
    f.execute.mockImplementationOnce(async () => {
      Object.assign(f.plan.steps[1], {status:'in_progress', result:{assistant_execution:{ version:1, state:'running', orphan_plan_claim_id:f.claim.claim_id }}});
      throw new Error('effect unknown');
    });
  }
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

it.each(['needs_input','failed','progress_report'])('does not proceed past the worker’s persisted %s',async executionStatus => {
  const f=fixture(); f.execute.mockResolvedValue({executionStatus}); expect(await f.run()).toBe(executionStatus);
  expect(f.execute).toHaveBeenCalledTimes(1); expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.rpc.mock.calls.map(([name]) => name)).toEqual(['claim_ready_orphan_plan']);
});

it('stops on the worker\'s confirmed cancellation without another turn or plan write', async () => {
  const f = fixture();
  f.execute.mockResolvedValueOnce({ executionStatus: 'cancelled', isDone: false, text: 'Plan cancelled before any step operation.', turns: 1 });
  expect(await f.run()).toBe('cancelled');
  expect(f.execute.mock.calls.map(args => [args[2].id, args[6]])).toEqual([['a', undefined]]);
  expect(f.rpc.mock.calls.map(([name]) => name)).toEqual(['claim_ready_orphan_plan']);
  expect(f.delay).not.toHaveBeenCalled();
  expect(f.release.mock.calls).toEqual([[f.claim.plan_id, f.token]]);
});

it('passes the old per-step limit using the committed history and normal tools, then completes both steps', async () => {
  const { f, h } = runnerFixture();
  h.processAssistantTurn.mockImplementation(async (ctx, messages) => {
    expect(ctx.preResponseOnly).not.toBe(true);
    const turn = h.processAssistantTurn.mock.calls.length;
    if (turn > 106) throw new Error('Unexpected inference after both steps should have finished');
    if (ctx.executionOptions.step_id === 'b') {
      return h.reportTurn(ctx, messages, {status:'completed', summary:'Verified the complete inventory.'});
    }
    if (turn > 1) expect(messages).toContainEqual({role:'assistant', content:`Checked row ${turn - 1}.`});
    if (turn === 105) return h.reportTurn(ctx, messages, {status:'completed', summary:'Checked all 104 rows.'});
    return h.result([...messages, {role:'assistant', content:`Checked row ${turn}.`}]);
  });
  expect(await f.run()).toBe('completed');
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(106);
  expect(f.deliverTurn.mock.calls.map(args => args[3])).toEqual([...Array(105).fill('a'), 'b']);
  expect(f.execute.mock.calls.every(args => args[6] === undefined)).toBe(true);
  expect(h.persisted.steps).toMatchObject([
    { id:'a', status:'completed', actual_output:'Checked all 104 rows.' },
    { id:'b', status:'completed', actual_output:'Verified the complete inventory.' },
  ]);
  expect(h.updateInstancePlanCore.mock.calls.some(([patch]) => patch.status === 'paused')).toBe(false);
  expect(f.rpc.mock.calls.map(([name]) => name)).toEqual(['claim_ready_orphan_plan']);
  expect(f.release).toHaveBeenCalledWith(f.claim.plan_id, f.token);
});

it('continues the same long step beyond 500 turns, then respects an explicit input request on the next step', async () => {
  const f = fixture();
  f.execute.mockImplementation(async (_ctx, _plan, step) => ({
    executionStatus: step.id === 'b' ? 'needs_input' : f.execute.mock.calls.length > 505 ? 'completed' : 'checkpointed',
  }));
  expect(await f.run()).toBe('needs_input');
  expect(f.deliverTurn.mock.calls.map(args => args[3])).toEqual([...Array(506).fill('a'), 'b']);
  expect(f.execute.mock.calls.every(args => args[6] === undefined)).toBe(true);
  expect(f.rpc.mock.calls.map(([name]) => name)).toEqual(['claim_ready_orphan_plan']);
});

it('advances normally when the total work across distinct steps exceeds 500 turns', async () => {
  const f = fixture();
  f.plan.steps = Array.from({ length: 505 }, (_, order) => ({ id: String(order), order, status: 'pending' }));
  expect(await f.run()).toBe('completed');
  expect(f.execute.mock.calls.map(args => args[2].id)).toEqual(f.plan.steps.map(step => step.id));
  expect(f.execute.mock.calls.every(args => args[6] === undefined)).toBe(true);
  expect(f.rpc.mock.calls.map(([name]) => name)).toEqual(['claim_ready_orphan_plan']);
});

it('bounds consecutive read failures, not separate incidents across a long healthy step', async () => {
  const f = fixture();
  const failures = [100,101,500,501];
  f.execute.mockImplementation(async (_ctx, _plan, step) => {
    const turn = f.execute.mock.calls.length;
    if (failures.includes(turn)) throw new Error('Read unavailable');
    if (turn >= 503) return { executionStatus: 'completed' };
    Object.assign(f.plan.steps.find(s => s.id === step.id)!, {status:'in_progress', result:{assistant_execution:{version:1,
      resultContractVersion:2, state:'exhausted', orphan_plan_claim_id:f.claim.claim_id,
      turns:turn, messages:[{role:'assistant',content:`Observation ${turn}`}]}}});
    return { executionStatus: 'checkpointed' };
  });
  expect(await f.run()).toBe('completed');
  expect(f.delay.mock.calls).toEqual([[1000], [2000], [1000], [2000]]);
  expect(f.execute.mock.calls.flatMap((args, i) => args[7] ? [[i + 1, args[7].retryCount]] : []))
    .toEqual([[101,1],[102,2],[501,1],[502,2]]);
  expect(f.execute).toHaveBeenCalledTimes(504);
  expect(f.rpc.mock.calls.map(([name]) => name)).toEqual(['claim_ready_orphan_plan']);
});


it.each(['insufficient_credits','deferred'] as const)('reports %s only with scoped stop acknowledgement', async status => {
  for (const active of [true,false]) {
    const f = fixture();
    f.execute.mockResolvedValue({executionStatus:status});
    f.rpc.mockResolvedValueOnce({data:f.claim}).mockResolvedValueOnce({data:active});
    expect(await f.run()).toBe(active ? status : 'claim_inactive');
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(f.rpc.mock.calls[1]).toEqual(['pause_orphan_plan', {p_plan_id:f.claim.plan_id, p_claim_id:f.claim.claim_id,
      p_reason:status === 'deferred' ? 'interrupted' : status}]);
  }
});

it('reports a sanitized unavailable continuation even when both finalizers fail', async () => {
  const f = fixture(); const original = new Error('Uncertain effect');
  f.execute.mockImplementation(async () => {
    Object.assign(f.plan.steps[1], {status:'in_progress', result:{assistant_execution:{version:1, state:'running', orphan_plan_claim_id:f.claim.claim_id}}});
    throw original;
  });
  f.rpc.mockResolvedValueOnce({data:f.claim}).mockResolvedValueOnce({error:{message:'contention'}});
  f.release.mockRejectedValue(new Error('Release unavailable'));
  await expect(f.run()).rejects.toThrow('No confirmed continuation');
  expect(f.execute).toHaveBeenCalledTimes(1); expect(f.rpc).toHaveBeenCalledTimes(2);
});

it('never reports success on a malformed stop acknowledgement, nor replays the turn or pause in a catch', async () => {
  const f = fixture();
  f.execute.mockResolvedValue({executionStatus:'deferred'});
  f.rpc.mockResolvedValueOnce({data:f.claim}).mockResolvedValueOnce({data:null});
  await expect(f.run()).rejects.toThrow('pause unconfirmed');
  expect(f.execute).toHaveBeenCalledTimes(1); expect(f.rpc).toHaveBeenCalledTimes(2);
});

it.each([undefined, {}, {failure:'unknown'}, {failure:'turn_interrupted', retryNotBefore:'soon'}])(
  'does not retry or pause on an unrecognized turn result: %j', async executionStatus => {
    const f = fixture(); f.execute.mockResolvedValue({executionStatus});
    expect(await f.run()).toBe('reconciliation_required');
    expect(f.rpc.mock.calls.map(([name]) => name)).toEqual(['claim_ready_orphan_plan']);
    expect(f.execute).toHaveBeenCalledTimes(1);
  });


it('recovers a failed discovery turn from its saved history without another claim or pause', async () => {
  const f = fixture();
  f.execute.mockImplementationOnce(async () => {
    Object.assign(f.plan.steps[1], {status:'in_progress', result:{assistant_execution:{version:1,
      resultContractVersion:2, state:'exhausted', orphan_plan_claim_id:f.claim.claim_id, turns:3,
      messages:[{role:'tool',content:'Acknowledged read'}]}}});
    throw new AssistantExecutionBoundaryError();
  });
  expect(await f.run()).toBe('completed');
  expect(f.delay.mock.calls).toEqual([[1000]]);
  expect(f.execute.mock.calls.map(args => args[2].id)).toEqual(['a','a','b']);
  expect(f.execute.mock.calls.map(args => args[7])).toEqual([undefined, {retryCount:1, failure:'execution_boundary'}, undefined]);
  expect(f.rpc).toHaveBeenCalledTimes(1);
});

it('bounds repeated read failures and reports interruption, not an unconfirmed write', async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) f.execute.mockRejectedValueOnce(new Error('Read unavailable'));
  expect(await f.run()).toBe('interrupted');
  expect(f.delay.mock.calls).toEqual([[1000],[2000]]);
  expect(f.execute).toHaveBeenCalledTimes(3);
  expect(f.rpc.mock.calls.at(-1)?.[1].p_reason).toBe('interrupted');
});

it('skips a committed step after a lost reply and never retries after loss of authority', async () => {
  const f = fixture(); f.execute.mockImplementationOnce(async () => {
    Object.assign(f.plan.steps[1], {status:'completed', result:{assistant_execution:null}, completed_at:new Date().toISOString(), actual_output:'Done'});
    throw new Error('Reply lost');
  });
  expect(await f.run()).toBe('completed'); expect(f.execute.mock.calls.map(args => args[2].id)).toEqual(['a','b']);
  const g = fixture(); g.execute.mockImplementationOnce(async () => {
    g.check.mockRejectedValue(new Error('Not owned')); throw new Error('Reply lost');
  });
  await expect(g.run()).rejects.toThrow('Not owned'); expect(g.execute).toHaveBeenCalledTimes(1);
});

it.each(['foreign','malformed','awaiting_input','unsafe','budget','billing','credits'] as const)('does not replay %s checkpoints', async kind => {
  const f = fixture(); f.execute.mockImplementationOnce(async () => {
    Object.assign(f.plan.steps[1], {status:'in_progress', result:{assistant_execution:{version:1,
      resultContractVersion:2, state:'exhausted', orphan_plan_claim_id:kind==='foreign'?randomUUID():f.claim.claim_id,
      turns:1, messages:kind==='malformed'?[]:[{role:'user',content:'Go'}], awaitingInput:kind==='awaiting_input',
      ...(kind==='unsafe' && {uncertainToolEffect:true}), recoveryBudgetExhausted:kind==='budget', billingUnconfirmed:kind==='billing', manualResumeOnly:kind==='credits'}}});
    throw new Error('Turn unavailable');
  });
  if (kind==='credits') expect(await f.run()).toBe('insufficient_credits');
  else await expect(f.run()).rejects.toThrow('No confirmed continuation');
  expect(f.delay).not.toHaveBeenCalled(); expect(f.execute).toHaveBeenCalledTimes(1);
});


it('does not replay an unconfirmed charge just because no Records write was dispatched', async () => {
  const f = fixture(); f.execute.mockResolvedValue({ executionStatus:'reconciliation_required' });
  expect(await f.run()).toBe('reconciliation_required');
  expect(f.delay).not.toHaveBeenCalled(); expect(f.execute).toHaveBeenCalledTimes(1);
  expect(f.rpc.mock.calls.at(-1)?.[1].p_reason).toBe('reconciliation_required');
});


it('recognizes a lost final reply only by an exact terminal receipt, without reacquiring the retired claim', async () => {
  const f = fixture();
  f.plan.steps.splice(1);
  f.rpc.mockResolvedValueOnce({ data:f.claim }).mockResolvedValueOnce({ data:true });
  f.execute.mockImplementationOnce(async () => { f.check.mockRejectedValue(new Error('Retired')); throw new Error('Transport lost'); });
  expect(await f.run()).toBe('completed');
  expect(f.rpc.mock.calls.at(-1)).toEqual(['read_orphan_plan_completion', {p_plan_id:f.claim.plan_id, p_claim_id:f.claim.claim_id, p_step_id:'b'}]);
  expect(f.execute).toHaveBeenCalledTimes(1); expect(f.delay).not.toHaveBeenCalled();
});

it.each(['late completion','late final receipt','still running','reset to pending','partial checkpoint','unwitnessed final','lost claim'])
('reconciles a lost delivery using only scoped reads: %s', async kind => {
  const f = fixture();
  const final = kind === 'late final receipt' || kind === 'unwitnessed final';
  if (final) f.plan.steps.splice(0, 1); // only a
  const step = f.plan.steps.find(s => s.id === 'a')!;
  const cp = {version:1, resultContractVersion:2, state:'running', effectGateId:randomUUID(), orphan_plan_claim_id:f.claim.claim_id,
    turns:1, messages:[{role:'user',content:'Run this step'}]};
  f.deliverTurn.mockImplementationOnce(async () => {
    Object.assign(step, {status:'in_progress', result:{assistant_execution:cp}});
    throw new Error('Worker reply lost');
  });
  f.delay.mockImplementationOnce(async () => {
    if (kind === 'lost claim') f.check.mockRejectedValue(new Error('Revoked'));
    if (kind === 'reset to pending') Object.assign(step, {status:'pending',result:null});
    if (kind === 'partial checkpoint') {
      const {effectGateId, ...partial} = cp;
      Object.assign(step, {result:{assistant_execution:{...partial, state:'exhausted', turns:2}}});
    }
    if (kind === 'late completion' || final) Object.assign(step, {status:'completed', completed_at:new Date().toISOString(),
      actual_output:'Original turn finished', result:{assistant_execution:null}});
    if (kind === 'late final receipt') {
      f.rpc.mockResolvedValueOnce({data:true});
      f.check.mockRejectedValue(new Error('Retired claim'));
    }
  });
  expect(await f.run()).toBe(kind.startsWith('late') ? 'completed' : 'reconciliation_required');
  expect(f.delay.mock.calls).toEqual([[1000]]);
  expect(f.deliverTurn.mock.calls.map(args => args[3])).toEqual(kind === 'late completion' ? ['a','b'] : ['a']);
  expect(f.rpc.mock.calls.map(([name]) => name)).not.toContain('pause_orphan_plan');
  if (final) expect(f.rpc.mock.calls.filter(([name]) => name === 'read_orphan_plan_completion')).toEqual(Array(2).fill(
    ['read_orphan_plan_completion', {p_plan_id:f.claim.plan_id,p_claim_id:f.claim.claim_id,p_step_id:'a'}]));
  expect(f.release).toHaveBeenCalledWith(f.claim.plan_id, f.token);
});

it('does not pay for another model decision on an SDK failure just because the starting checkpoint still looks pristine', async () => {
  const f = fixture(); f.deliverTurn.mockRejectedValueOnce(new Error('Ambiguous delivery'));
  expect(await f.run()).toBe('reconciliation_required');
  expect(f.delay.mock.calls).toEqual([[1000]]); expect(f.deliverTurn).toHaveBeenCalledTimes(1);
  expect(f.execute).not.toHaveBeenCalled();
});

it('hands a confirmed provider delay to cron and resumes only the unfinished step', async () => {
  const f = fixture();
  const impl = f.rpc.getMockImplementation()!;
  f.rpc.mockImplementation(async (name,args) => name === 'defer_orphan_read' ? {data:true} : impl(name,args));
  f.execute.mockImplementationOnce(async () => {
    Object.assign(f.plan.steps[1], {status:'completed', completed_at:'now', result:{assistant_execution:null}});
    return {executionStatus:'completed'};
  }).mockImplementationOnce(async () => {
    Object.assign(f.plan.steps[0], {status:'in_progress',result:{assistant_execution:{version:1,state:'exhausted',turns:2,
      messages:[{role:'user',content:'Continue'}],resultContractVersion:2,orphan_plan_claim_id:f.claim.claim_id}}});
    throw new CustomerRoutingError('CUSTOMER_PROVIDER_TRANSIENT_REJECTED', Date.now()+120_000);
  });
  expect(await f.run()).toBe('deferred');
  expect(f.rpc.mock.calls.at(-1)).toEqual(['defer_orphan_read',expect.objectContaining({p_step:'b',p_delay_ms:expect.any(Number)})]);
  f.rpc.mockResolvedValueOnce({data:{...f.claim,resume_step:'b'}});
  expect(await f.run()).toBe('completed');
  expect(f.execute.mock.calls.map(args=>args[2].id)).toEqual(['a','b','b']);
});

it('honors provider backpressure instead of an immediate new inference', async () => {
  const f = fixture();
  f.execute.mockRejectedValueOnce(new CustomerRoutingError('CUSTOMER_PROVIDER_TRANSIENT_REJECTED', Date.now()+30_000));
  expect(await f.run()).toBe('completed');
  expect(f.delay).toHaveBeenCalledTimes(1); expect(f.delay.mock.calls[0][0]).toBeGreaterThan(25_000);
  expect(f.execute.mock.calls[1][7]).toEqual({retryCount:1, failure:'provider_unavailable'});
  const g=fixture(); g.execute.mockRejectedValueOnce(new CustomerRoutingError('CUSTOMER_PROVIDER_TRANSIENT_REJECTED', Date.now()+120_000));
  expect(await g.run()).toBe('interrupted'); expect(g.execute).toHaveBeenCalledTimes(1); expect(g.delay).not.toHaveBeenCalled();
});

it('never forwards raw exception text into the recovery prompt or cross-step state', async () => {
  const f=fixture(); const privateDiagnostic = 'Private provider diagnostic: ' + randomUUID();
  f.execute.mockRejectedValueOnce(new Error(privateDiagnostic));
  expect(await f.run()).toBe('completed');
  expect(f.execute.mock.calls[1][7]).toEqual({retryCount:1, failure:'turn_interrupted'});
  expect(JSON.stringify(f.execute.mock.calls)).not.toContain(privateDiagnostic);
  expect(f.execute.mock.calls[2][7]).toBeUndefined();
});

// Real orchestrator and step runner; claim, lock, revision-checked saves and inference stay local.
function runnerFixture(cancellation?: ReturnType<typeof cancellationFixture>) {
  const f = fixture(cancellation?.claim), h = cancellation?.h ?? harness();
  const first = {id:'a', order:1, status:'pending', title:'Recover the inventory', instructions:'Use existing evidence'};
  const second = {id:'b', order:2, status:'pending', title:'Verify the inventory', instructions:'Use step one'};
  f.plan.steps = [first, second];
  Object.assign(h.context.executionOptions, {instance_id:f.claim.instance_id, site_id:f.claim.site_id, user_id:f.claim.user_id});
  h.context.instance.user_id = f.claim.user_id;
  Object.assign(h.persisted, f.plan, {id:f.claim.plan_id, metadata:{...h.persisted.metadata, orphan_plan_action_id:randomUUID()}});
  Object.assign(f.context,h.context);
  f.execute.mockImplementation((...args) => (h.planSteps.executePlanStep as (...params:any[]) => Promise<any>)(...args));
  return { f, h };
}

it('honors loss of authority between healthy turns instead of resuming on an old checkpoint', async () => {
  const { f, h } = runnerFixture();
  h.processAssistantTurn.mockImplementationOnce(async (_ctx, messages) =>
    h.result([...messages, {role:'assistant', content:'Read the inventory.'}]));
  f.deliverTurn.mockImplementationOnce(async (...args) => {
    const status = await f.steps.orphanTurn(...args);
    expect(status).toBe('checkpointed');
    // A manual stop retired the claim before the next dispatch.
    Object.assign(h.persisted, {status:'paused', updated_at:'manual-stop'});
    h.checkClaim.mockResolvedValue({data:false});
    f.check.mockRejectedValue(new Error('Claim retired'));
    return status;
  });
  f.rpc.mockResolvedValueOnce({data:f.claim}).mockResolvedValueOnce({data:false});
  await expect(f.run()).rejects.toThrow('Claim retired');
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
  expect(h.updateInstancePlanCore).toHaveBeenCalledTimes(2); // only the first turn's checkpoint writes
  expect(h.persisted).toMatchObject({status:'paused', updated_at:'manual-stop'});
  expect(f.rpc.mock.calls.map(([name]) => name)).toEqual(['claim_ready_orphan_plan', 'pause_orphan_plan']);
  expect(f.acquire).toHaveBeenCalledTimes(1);
  expect(f.release.mock.calls).toEqual([[f.claim.plan_id, f.token]]);
});

it.each(['RPC lost, no witness','RPC lost, witnessed','malformed witness','witness read failed',
  'delivery lost, no witness','delivery lost, late witness','delivery lost, retired claim','denied, pause conflicted'])
('stops the real cancellation path without a second plan write or inference: %s', async situation => {
  const lostDelivery = situation.startsWith('delivery lost');
  const denied = situation.startsWith('denied');
  const cancellation = cancellationFixture(true, denied ? 'denied' : 'lost');
  const { f, h } = runnerFixture(cancellation);
  const label = 'The only authorized source has been withdrawn.';
  cancellation.reportArgs.summary = label;
  let witnessed = situation === 'RPC lost, witnessed' || situation.endsWith('retired claim');
  // A concurrent writer can invalidate our CAS without retiring the claim.
  // Inject only at the RPC transport; let the native host decide whether to dispatch.
  const transport = cancellation.rpc.getMockImplementation()!;
  cancellation.rpc.mockImplementationOnce((name, args) => {
    h.persisted.updated_at = 'concurrent-revision';
    return transport(name, args);
  });
  if (lostDelivery) f.deliverTurn.mockImplementationOnce(async (...args) => {
    expect(await f.steps.orphanTurn(...args)).toBe('cancellation_unconfirmed');
    if (situation.endsWith('retired claim')) f.check.mockRejectedValue(new Error('Retired'));
    throw new Error('Worker reply lost');
  });
  f.delay.mockImplementation(async () => { if (situation.endsWith('late witness')) witnessed = true; });
  f.rpc.mockImplementation(async name => {
    if (name === 'claim_ready_orphan_plan') return {data:f.claim};
    expect(name).toBe('read_orphan_plan_cancellation');
    if (situation === 'witness read failed') throw new Error('Storage unavailable');
    return {data: situation === 'malformed witness' ? 'true' : witnessed};
  });
  expect(await f.run()).toBe(witnessed || situation.endsWith('late witness') ? 'cancelled' : 'reconciliation_required');
  const reads = lostDelivery && !situation.endsWith('retired claim') ? 2 : 1;
  expect(f.rpc.mock.calls).toEqual([['claim_ready_orphan_plan', {p_plan_id:f.claim.plan_id}], ...Array(reads).fill([
    'read_orphan_plan_cancellation', {p_plan_id:f.claim.plan_id, p_claim_id:f.claim.claim_id, p_step_id:'a',
      p_user_id:f.claim.user_id, p_site_id:f.claim.site_id, p_instance_id:f.claim.instance_id}])]);
  const write = h.updateInstancePlanCore.mock.results[0];
  if (write?.type !== 'return') throw new Error('Expected a returned start checkpoint');
  const start = await write.value;
  expect(start.data.updated_at).not.toBe(f.plan.updated_at);
  expect(cancellation.rpc.mock.calls).toEqual([['cancel_assistant_plan_execution_v2', {p_plan_id:f.claim.plan_id, p_claim_id:f.claim.claim_id,
    p_site_id:f.claim.site_id, p_instance_id:f.claim.instance_id, p_user_id:f.claim.user_id, p_step_id:'a', p_action_id:null,
    p_expected_updated_at:start.data.updated_at}]]);
  expect(h.updateInstancePlanCore).toHaveBeenCalledTimes(denied ? 2 : 1); // pre-inference checkpoint + only the allowed denied CAS
  if (denied) expect(h.updateInstancePlanCore.mock.calls[1]).toEqual([{plan_id:f.claim.plan_id, instance_id:f.claim.instance_id,
    site_id:f.claim.site_id, status:'paused'}, {trustedRunner:true, orphanActorId:f.claim.user_id, expectedUpdatedAt:start.data.updated_at}]);
  expect(h.persisted).toMatchObject({status:'in_progress', updated_at:'concurrent-revision'});
  const observed = JSON.stringify([h.updateInstancePlanCore.mock.calls, f.rpc.mock.calls, cancellation.rpc.mock.calls, await f.execute.mock.results[0].value]);
  for (const value of [label, cancellation.detail]) expect(observed).not.toContain(value);
  expect(cancellation.actor.executor).toHaveBeenCalledTimes(1);
  expect(h.processAssistantTurn).toHaveBeenCalledTimes(1);
  expect(f.deliverTurn).toHaveBeenCalledTimes(1);
  expect(f.release).toHaveBeenCalledWith(f.claim.plan_id, f.token);
});

it('continues from discovery evidence and a failed report, then executes the next step exactly once', async () => {
  const { f, h } = runnerFixture();
  const discovery = {role:'tool',tool_call_id:'read-receipt',content:'Location of the existing inventory'};
  const report = async (ctx: any, messages: any[], status: 'completed'|'failed', summary: string) => {
    await ctx.customTools.find((t:any)=>t.name==='plan_result').execute({ status, summary });
    return h.result([...messages, {role:'assistant',content:summary}], true, summary);
  };
  h.processAssistantTurn
    .mockImplementationOnce(async (_ctx,messages) => h.result([...messages,
      {role:'assistant', content:null, tool_calls:[{id:'read-receipt', type:'function', function:{name:'tools', arguments:'{"action":"describe","name":"instance_history"}'}}]}, discovery]))
    .mockRejectedValueOnce(new AssistantExecutionBoundaryError())
    .mockImplementationOnce(async (ctx,messages) => {
      expect(messages).toContainEqual(discovery);
      expect(JSON.stringify({prompt:ctx.systemPrompt,messages})).toMatch(/previous attempt failed/i);
      return report(ctx,messages,'failed','The current inventory has a missing row.');
    })
    .mockImplementationOnce(async (ctx,messages) => {
      expect(ctx.executionOptions.step_id).toBe('a');
      expect(messages).toContainEqual(discovery);
      expect(JSON.stringify(messages)).toContain('missing row');
      return report(ctx,messages,'completed','Recovered the verified inventory.');
    })
    .mockImplementationOnce(async (ctx,messages) => {
      expect(ctx.executionOptions.step_id).toBe('b');
      expect(JSON.stringify({prompt:ctx.systemPrompt,messages})).toContain('Recovered the verified inventory.');
      return report(ctx,messages,'completed','Verified the inventory.');
    });
  expect(await f.run()).toBe('completed');
  expect(f.execute.mock.calls.map(args=>args[2].id)).toEqual(['a','a','a','a','b']);
  expect(h.persisted.steps.map((s:any)=>s.status)).toEqual(['completed','completed']);
  expect(f.rpc.mock.calls.map(([name])=>name)).toEqual(['claim_ready_orphan_plan']);
});
