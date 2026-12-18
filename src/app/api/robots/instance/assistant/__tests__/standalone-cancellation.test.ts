import {randomBytes, randomUUID} from 'node:crypto';
import {harness} from './helpers/plan-exhaustion-runtime';
import {turn} from './assistant-turn-fixture';
import {loadRuntimeModule} from '@/lib/custom-automation/test-helpers/load-runtime-module';
import * as scope from '@/app/api/cron/orphan-plans/scope';
import {checkSiteInferenceAdmission} from '@/lib/services/robot-instance/assistant-inference-admission';
import {InsufficientCreditsError} from '@/lib/services/billing/credit-exhaustion-message';
import {createAssistantOnStepHandler} from '@/lib/services/robot-instance/assistant-logging';
import {summarizeRecoveryTool} from '@/lib/services/robot-instance/assistant-recovery-context';
import {supabaseAdmin} from '@/lib/database/supabase-client';
jest.mock('@/lib/database/supabase-client', () => ({supabaseAdmin:{from:jest.fn()}}));
jest.mock('../workspace-tools', () => ({ createAssistantWorkspaceTools:() => [] }));

function fixture(orphan:boolean, mode: string) {
  const claim = {plan_id:randomUUID(),instance_id:randomUUID(),user_id:randomUUID(),site_id:randomUUID(),claim_id:randomUUID()};
  const actionId = randomUUID(), detail = randomBytes(24).toString('hex');
  const rpc = jest.fn((_name:string,args:any) => ({ abortSignal:async () => {
    if (mode === 'lost') throw new Error(detail);
    return {data:{plan_id:args.p_plan_id,step_id:args.p_step_id,execution_id:mode === 'foreign ack' ? randomUUID() : args.p_claim_id ?? args.p_action_id,
      outcome:mode === 'denied' || mode === 'conflict' ? mode : 'cancelled'}};
  }}));
  const cancel = loadRuntimeModule<typeof import('../standalone-cancellation')>('src/app/api/robots/instance/assistant/standalone-cancellation.ts', {
    '@/lib/database/supabase-client':{supabaseAdmin:{rpc}}, '@/app/api/cron/orphan-plans/scope':scope,
  });
  const h = harness(cancel), actor = turn();
  delete h.persisted.steps[0].result;
  Object.assign(h.context.executionOptions,claim,{instance_id:claim.instance_id,site_id:claim.site_id,user_id:claim.user_id});
  Object.assign(h.context.instance,{user_id:claim.user_id});
  Object.assign(h.persisted,{id:claim.plan_id, metadata:{assistant_cancel_protocol:2}});
  if (!orphan) Object.assign(h.context,{recoveryScope:{userMessageLogId:actionId}});
  const update = h.updateInstancePlanCore.getMockImplementation()!;
  h.updateInstancePlanCore.mockImplementation(async (patch,opts) => {const r=await update(patch,opts);return {...r,data:{...r.data,id:claim.plan_id,status:h.persisted.status}};});
  h.processAssistantTurn.mockImplementation(actor.run);
  actor.getTools.mockImplementation(async (...args:any[]) => args[3]); // local native catalog only
  actor.executor.mockImplementation(async (messages,_instance,opts) => {
    const boundary = opts.executionBoundary;
    if (mode === 'credit') await checkSiteInferenceAdmission(boundary,async () => {throw new InsufficientCreditsError('credit');});
    const id=randomUUID(), args={status:'cancelled',thought_process:detail};
    const call={id,type:'function',function:{name:'plan_result',arguments:JSON.stringify(args)}};
    const report=opts.custom_tools.find((t:any) => t.name==='plan_result');
    if (mode !== 'old executor') {
      await boundary.beforeModel({});
      await boundary.onModelMessage({role:'assistant',tool_calls:mode==='sibling' ? [call,call] : [call]});
    }
    const execute=()=>report.execute(args);
    const result=mode==='old executor' ? await execute() : await boundary.executeTool({id,name:'plan_result',args},execute);
    const rows=[...messages,{role:'assistant',tool_calls:[call]}, {role:'tool',tool_call_id:id,name:'plan_result',content:JSON.stringify(result)}];
    if (mode !== 'old executor' && mode !== 'unfinished') await boundary.afterTurn(rows);
    return {messages:rows,text:detail,usage:{},steps:[],isDone:false};
  });
  return {h,rpc,detail,claim,actionId,run:()=>h.planSteps.executePlanStep(h.context,{id:claim.plan_id},{id:'step-1'},orphan ? undefined : actionId,randomUUID(),orphan ? claim : undefined)};
}

it.each([true,false])('settles only on bound native hooks + one exact v2 receipt (orphan=%s)',async orphan => {
  const f=fixture(orphan,'approved');
  expect(await f.run()).toMatchObject({executionStatus:'cancelled',messages:[],steps:[]});
  expect(f.rpc).toHaveBeenCalledTimes(1);
  expect(f.rpc.mock.calls[0]).toEqual(['cancel_assistant_plan_execution_v2', {p_plan_id:f.claim.plan_id,p_step_id:'step-1',
    p_action_id:orphan ? null : f.actionId,p_claim_id:orphan ? f.claim.claim_id : null,p_expected_updated_at:f.h.persisted.updated_at,
    p_site_id:f.claim.site_id,p_instance_id:f.claim.instance_id,p_user_id:f.claim.user_id}]);
  expect(f.h.updateInstancePlanCore).toHaveBeenCalledTimes(1); // starting checkpoint, no fallback
  expect(JSON.stringify(f.rpc.mock.calls)).not.toContain(f.detail);
});

it.each(['old executor','unfinished','sibling','denied','conflict','lost','foreign ack'])('fails closed without terminal writes: %s',async mode => {
  const f=fixture(true,mode), ambiguous=mode==='lost'||mode==='foreign ack';
  expect((await f.run()).executionStatus).toBe(ambiguous ? 'cancellation_unconfirmed' : mode==='denied' ? 'cancellation_denied' : 'cancellation_paused');
  expect(f.rpc).toHaveBeenCalledTimes(['unfinished','old executor','sibling'].includes(mode) ? 0 : 1);
  expect(f.h.updateInstancePlanCore).toHaveBeenCalledTimes(ambiguous ? 1 : 2);
  if (!ambiguous) expect(f.h.updateInstancePlanCore.mock.calls[1][0]).toEqual({plan_id:f.claim.plan_id,instance_id:f.claim.instance_id,site_id:f.claim.site_id,status:'paused'});
  expect(JSON.stringify(f.h.persisted)).not.toContain(f.detail);
});

it('retains exact pre-dispatch credit denial through the composed orphan boundary',async () => {
  const f=fixture(true,'credit');
  expect(await f.run()).toMatchObject({creditExhausted:true});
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