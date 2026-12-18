import { randomBytes, randomUUID } from 'node:crypto';
import { cancellationFixture as fixture, checkpointWriter } from './helpers/plan-exhaustion-runtime';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import * as scope from '@/app/api/cron/orphan-plans/scope';
import { createAssistantOnStepHandler } from '@/lib/services/robot-instance/assistant-logging';
import { summarizeRecoveryTool } from '@/lib/services/robot-instance/assistant-recovery-context';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { cancellationTrace } from '../cancellation-trace';
import { createAssistantStepResult } from '../step-result';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('../workspace-tools', () => ({ createAssistantWorkspaceTools: () => [] }));

it.each([true,false])('settles only on bound native hooks + one exact v2 receipt (orphan=%s)',async orphan => {
  const f=fixture(orphan,'approved');
  // Model-supplied diagnostic text and authority-looking keys must not enter
  // the scoped RPC, checkpoint, or response. Not even a truncated/redacted reason.
  const secrets = Array.from({ length: 3 }, () => randomBytes(24).toString('hex'));
  const url = new URL('https://source.example.test/resource');
  url.username = secrets[0]; url.password = secrets[1];
  const label = 'Source retired';
  Object.assign(f.reportArgs, { summary: `${label}. ${url.href} Bearer ${secrets[2]}\n${'x'.repeat(3000)}`,
    plan_id: randomUUID(), step_id: 'other', action_id: randomUUID() });
  const result = await f.run();
  expect(result).toMatchObject({executionStatus:'cancelled',messages:[],steps:[]});
  expect(f.rpc).toHaveBeenCalledTimes(1);
  expect(f.rpc.mock.calls[0]).toEqual(['cancel_assistant_plan_execution_v2', {p_plan_id:f.claim.plan_id,p_step_id:'step-1',
    p_action_id:orphan ? null : f.actionId,p_claim_id:orphan ? f.claim.claim_id : null,p_expected_updated_at:f.h.persisted.updated_at,
    p_site_id:f.claim.site_id,p_instance_id:f.claim.instance_id,p_user_id:f.claim.user_id}]);
  expect(f.h.updateInstancePlanCore).toHaveBeenCalledTimes(1); // starting checkpoint, no fallback
  for (const value of [label, ...secrets, f.detail]) {
    expect(JSON.stringify([f.rpc.mock.calls, f.h.persisted, result])).not.toContain(value);
  }
});

it.each(['old executor','unfinished','sibling','duplicate','denied','conflict','lost','foreign ack'])('fails closed without terminal writes: %s',async mode => {
  const f=fixture(true,mode), ambiguous=mode==='lost'||mode==='foreign ack';
  expect((await f.run()).executionStatus).toBe(ambiguous ? 'cancellation_unconfirmed' : mode==='denied' ? 'cancellation_denied' : 'cancellation_paused');
  expect(f.rpc).toHaveBeenCalledTimes(['unfinished','old executor','sibling','duplicate'].includes(mode) ? 0 : 1);
  expect(f.h.updateInstancePlanCore).toHaveBeenCalledTimes(ambiguous ? 1 : 2);
  if (!ambiguous) expect(f.h.updateInstancePlanCore.mock.calls[1][0]).toEqual({plan_id:f.claim.plan_id,instance_id:f.claim.instance_id,site_id:f.claim.site_id,status:'paused'});
  expect(JSON.stringify(f.h.persisted)).not.toContain(f.detail);
});

it('retains exact pre-dispatch credit denial through the composed orphan boundary',async () => {
  const f=fixture(true,'credit');
  expect(await f.run()).toMatchObject({ executionStatus: 'insufficient_credits', isDone: false, turns: 0, resumeFromStepId: 'step-1' });
  expect(f.h.persisted.steps[0].result.assistant_execution).toMatchObject({manualResumeOnly:true,state:'exhausted'});
  expect(f.rpc).not.toHaveBeenCalled();
});

it.each([false,true])('keeps cancel arguments/narration private without erasing a sibling outcome (routed=%s)',async routed => {
  const value=randomBytes(24).toString('hex'), id=randomUUID(), sibling=randomUUID(), rows:any[]=[];
  const args={status:'cancelled',summary:value,thought_process:value};
  const name=routed ? 'tools' : 'plan_result', input=routed ? {action:'call',name:'plan_result',args:JSON.stringify(args)} : args;
  const log=jest.spyOn(console,'log').mockImplementation(()=>{});
  jest.mocked(supabaseAdmin.from).mockImplementation(()=>({insert:(row:any)=>{rows.push(row);return {error:null,select:()=>({single:async()=>({data:{id:randomUUID()}})})};}}) as any);
  try {
    await createAssistantOnStepHandler('i','s','u','openrouter','p','step')({text:value, toolCalls:[{toolCallId:sibling,toolName:'record',args:{value}},
      {toolCallId:id,toolName:name,args:input}],toolResults:[{toolCallId:sibling,result:{success:true,data:{value}}},{toolCallId:id,result:{success:false,error:value}}]});
    const history=['unknown','returned'].map(outcome=>summarizeRecoveryTool({name,args:input,result:{value},outcome:outcome as 'unknown'|'returned',observedAt:'now'}));
    expect(rows.map(r=>r.log_type)).toEqual(['agent_action','tool_call','tool_call']);
    expect(rows[1]).toMatchObject({tool_name:'record',tool_result:{operation_outcome:'passed'}});
    expect(rows[2].tool_result.operation_outcome).toBe('failed');
    expect(JSON.stringify([log.mock.calls,rows,history])).not.toContain(value);
  } finally {log.mockRestore();}
});

// Keep the lower-level writer regressions too: an apparently scoped reply
// alone is not evidence. Drive the same live witness and native capture used
// above, and replace only the transport and ordinary revision-checked writes.
async function witnessedReport() {
  const trace = cancellationTrace(), boundary = trace.wrap(), capture = createAssistantStepResult(true);
  const id = randomUUID(), args = { status: 'cancelled' }, name = 'plan_result';
  await boundary.beforeModel({ system: '', messages: [], tools: [capture.tool], maxOutputTokens: 64 });
  const model = { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
  await boundary.onModelMessage(model);
  const receipt = await boundary.executeTool({ id, name, args }, () => capture.tool.execute(args));
  await boundary.afterTurn([model, { role: 'tool', name, tool_call_id: id, content: JSON.stringify(receipt) }]);
  expect(trace.verified()).toBe(true);
  return trace;
}

describe('one-shot v2 checkpoint writer', () => {
  const ids = { planId: randomUUID(), siteId: randomUUID(), userId: randomUUID(), instanceId: randomUUID() };
  const controlActionId = randomUUID(), input = { ...ids, controlActionId };
  const claim = { plan_id: ids.planId, site_id: ids.siteId, user_id: ids.userId, instance_id: ids.instanceId, claim_id: randomUUID() };
  const before = '2026-12-01T00:00:00.000Z', after = '2026-12-01T00:00:01.000Z', stepId = 'step-1';
  const ack = { outcome: 'cancelled', plan_id: ids.planId, step_id: stepId, execution_id: controlActionId };

  function writer() {
    const transport = jest.fn(), rpc = jest.fn(() => ({ abortSignal: transport }));
    const cancel = loadRuntimeModule<typeof import('../standalone-cancellation')>('src/app/api/robots/instance/assistant/standalone-cancellation.ts', {
      '@/lib/database/supabase-client': { supabaseAdmin: { rpc } }, '@/app/api/cron/orphan-plans/scope': scope,
    });
    const update = jest.fn().mockResolvedValue({ success: true, data: { updated_at: after, id: ids.planId, status: 'paused' } });
    return { rpc, transport, update, planStepWriter: checkpointWriter(update, undefined, cancel).planStepWriter };
  }

  it('pins cancellation to the latest acknowledged revision and refuses delayed writes', async () => {
    const f = writer(), save = f.planStepWriter(before, stepId), guard = jest.fn().mockResolvedValue(undefined);
    f.transport.mockResolvedValue({ data: ack, error: null });
    await save({}, 'start');
    const trace = await witnessedReport();
    expect(await save.cancel(input, trace, guard)).toBe('cancelled');
    expect(guard).toHaveBeenCalledTimes(1);
    expect(f.rpc).toHaveBeenCalledWith('cancel_assistant_plan_execution_v2', { p_plan_id: ids.planId, p_step_id: stepId,
      p_user_id: ids.userId, p_site_id: ids.siteId, p_instance_id: ids.instanceId, p_action_id: controlActionId,
      p_claim_id: null, p_expected_updated_at: after });
    await expect(save({}, 'delayed write')).rejects.toThrow();
    await expect(save.cancel(input, trace, guard)).rejects.toThrow('already attempted');
    expect(f.update).toHaveBeenCalledTimes(1); expect(f.rpc).toHaveBeenCalledTimes(1);
  });

  it.each(['denied', 'conflict'])('allows exactly one receipt-checked pause on an exact scoped %s', async outcome => {
    const f = writer(), guard = jest.fn().mockResolvedValue(undefined), save = f.planStepWriter(before, stepId, claim, guard);
    f.transport.mockResolvedValue({ data: { ...ack, outcome, execution_id: claim.claim_id }, error: null });
    const trace = await witnessedReport();
    expect(await save.cancel(ids, trace, undefined)).toBe(outcome);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(f.rpc).toHaveBeenCalledWith('cancel_assistant_plan_execution_v2', expect.objectContaining({ p_action_id: null,
      p_claim_id: claim.claim_id, p_expected_updated_at: before }));
    expect(f.update).toHaveBeenCalledWith({ plan_id: ids.planId, site_id: ids.siteId, instance_id: ids.instanceId, status: 'paused' },
      { trustedRunner: true, expectedUpdatedAt: before, orphanActorId: ids.userId });
    await expect(save.cancel(ids, trace, undefined)).rejects.toThrow('already attempted');
    await expect(save({ status: 'in_progress' }, 'continue')).rejects.toThrow();
    await expect(save({ status: 'paused' }, 'duplicate pause')).rejects.toThrow();
    expect(f.update).toHaveBeenCalledTimes(1); expect(f.rpc).toHaveBeenCalledTimes(1);
  });

  it('never grants plan/step cancellation through the ordinary checkpoint writer', async () => {
    const f = writer(), save = f.planStepWriter(before, stepId);
    await expect(save({ status: 'cancelled' }, 'shortcut')).rejects.toThrow('execution receipt');
    await expect(save({ steps: [{ id: stepId, status: 'cancelled' }] }, 'shortcut')).rejects.toThrow('execution receipt');
    expect(f.rpc).not.toHaveBeenCalled(); expect(f.update).not.toHaveBeenCalled();
  });

  it.each(['legacy', 'wrong claim', 'mixed scope', 'invalid action', 'missing lock', 'lock lost'])('does not write on %s', async mode => {
    const f = writer(), guard = jest.fn().mockResolvedValue(undefined);
    const orphan = ['wrong claim','mixed scope','missing lock','lock lost'].includes(mode);
    if (mode === 'lock lost') guard.mockRejectedValue(new Error('Lost lock'));
    const save = f.planStepWriter(before, stepId, orphan ? { ...claim, ...(mode === 'wrong claim' && { plan_id: randomUUID() }) } : undefined,
      mode === 'missing lock' ? undefined : guard);
    const request = { ...ids, controlActionId: mode === 'mixed scope' ? controlActionId : mode === 'invalid action' ? '' : undefined };
    expect(await save.cancel(request, await witnessedReport(), guard)).toBe('unconfirmed');
    expect(f.rpc).not.toHaveBeenCalled(); expect(f.update).not.toHaveBeenCalled();
  });

  it.each([null, { outcome: 'denied' }, { ...ack, outcome: 'other' }, { ...ack, execution_id: randomUUID() },
    { ...ack, plan_id: randomUUID() }, { ...ack, step_id: 'other' }, 'error', 'lost'])('never adopts, pauses, or retries after an unconfirmed reply: %j', async data => {
    const f = writer(), save = f.planStepWriter(before, stepId), guard = async () => {}, trace = await witnessedReport();
    if (data === 'lost') f.transport.mockRejectedValue(new Error('Private transport detail'));
    else if (data === 'error') f.transport.mockResolvedValue({ data: ack, error: { message: 'Private response detail' } });
    else f.transport.mockResolvedValue({ data, error: null });
    expect(await save.cancel(input, trace, guard)).toBe('unconfirmed');
    await expect(save({ status: 'paused' }, 'fallback')).rejects.toThrow();
    await expect(save.cancel(input, trace, guard)).rejects.toThrow('already attempted');
    expect(f.rpc).toHaveBeenCalledTimes(1); expect(f.update).not.toHaveBeenCalled();
  });
});
