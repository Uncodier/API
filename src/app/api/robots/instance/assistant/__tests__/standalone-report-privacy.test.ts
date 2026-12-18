import { randomBytes, randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { createAssistantOnStepHandler } from '@/lib/services/robot-instance/assistant-logging';
import { summarizeRecoveryTool } from '@/lib/services/robot-instance/assistant-recovery-context';
import { serializeInstanceHistoryLog } from '@/lib/services/robot-instance/instance-history-reader';
import { stepReportContext } from '../orphan-step-recovery';
import { cancelStandaloneExecution } from '../standalone-cancellation';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin:{ from:jest.fn(), rpc:jest.fn() } }));
afterEach(() => jest.restoreAllMocks());

it.each([false,true])('projects a cancellation and a skipped report before history persistence (routed=%s)', async routed => {
  const values = Array.from({length:4}, () => randomBytes(24).toString('hex'));
  const url = new URL('https://archive.example.test/files');
  url.username = values[0]; url.password = values[1];
  const summary = `Source unavailable ${url.href} Bearer ${values[2]}`;
  const args = {status:'cancelled',summary,thought_process:values[3]};
  const toolName = routed ? 'tools' : 'plan_result';
  const input = routed ? {action:'call',name:'plan_result',args:JSON.stringify(args)} : args;
  const receipt = {success:true,accepted:true,reported_status:'cancelled'};
  const accepted = routed ? {name:'plan_result',success:true,result:receipt} : receipt;
  const skipped = {success:false,executed:false,status:'skipped',error:'single_turn_tool_limit'};
  const writes:any[] = [];
  jest.mocked(supabaseAdmin.from).mockImplementation(() => ({insert:(row: any) => {
    writes.push(row); return {error:null,select:() => ({single:async () => ({data:{id:randomUUID()}})})};
  }}) as any);
  const log = jest.spyOn(console,'log').mockImplementation(() => {});
  await createAssistantOnStepHandler('instance','site','user','openrouter','plan','step',undefined,undefined,{standalonePlanStep:true})({text:summary,
    toolCalls:['a','b'].map(id => ({toolName,toolCallId:id,args:input})),
    toolResults:[accepted,skipped].map((result,i) => ({toolName,toolCallId:i ? 'b' : 'a', result, isError:Boolean(i)})),
  });
  expect(writes.map(row => row.log_type)).toEqual(['agent_action','tool_call','tool_call']);
  const history = writes.map(serializeInstanceHistoryLog);
  for (const value of values) expect(JSON.stringify([writes,history,log.mock.calls])).not.toContain(value);
  expect(writes[1].tool_args).toMatchObject({status:'cancelled',summary:expect.stringContaining('Source unavailable')});
  expect(writes[1].tool_result.output).toEqual(accepted);
  expect(writes[2].tool_args).toEqual({report:'not_accepted'});
  expect(writes[2].tool_result.output).toEqual(skipped);
  expect(args.summary).toBe(summary); // The evidence checker sees the actual (unmodified) intent.
  for (const outcome of ['unknown','returned'] as const) {
    const observation = summarizeRecoveryTool({name:toolName,args:input,result:receipt,outcome,observedAt:'now'});
    expect(JSON.parse(observation.args)).toEqual({report:'plan_result'});
    for (const sensitive of values) expect(JSON.stringify(observation)).not.toContain(sensitive);
  }
});

it('retains an accepted non-sensitive report for paged history, including data after the preview', async () => {
  const summary = 'row\n'.repeat(2250) + 'final verified row';
  const writes:any[] = [];
  jest.mocked(supabaseAdmin.from).mockImplementation(() => ({insert:(row:any) => {
    writes.push(row); return {error:null,select:() => ({single:async () => ({data:{id:randomUUID()}})})};
  }}) as any);
  await createAssistantOnStepHandler('instance','site','user','openrouter','plan','step',undefined,undefined,{standalonePlanStep:true})({toolCalls:[{toolCallId:'c',toolName:'plan_result',
    args:{status:'completed',summary}}], toolResults:[{toolCallId:'c',result:{success:true,accepted:true,reported_status:'completed'}}]});
  expect(JSON.parse(serializeInstanceHistoryLog(writes[1])).tool_args.summary).toBe(summary);
});

it('sends a well-formed RPC reason when the UTF-16 limit falls inside an emoji', async () => {
  const raw = 'a'.repeat(1999) + '😀 end';
  const progress = stepReportContext({id:'s'},[],{status:'cancelled',summary:raw});
  expect(progress.summary).toBe('a'.repeat(1999));
  const input = { planId:randomUUID(),siteId:randomUUID(),instanceId:randomUUID(),userId:randomUUID(),controlActionId:randomUUID(),summary:raw };
  const reply = {data:{outcome:'cancelled',plan_id:input.planId,step_id:'s',execution_id:input.controlActionId},error:null};
  jest.mocked(supabaseAdmin.rpc).mockImplementation(() => ({abortSignal:async () => reply}) as any);
  await expect(cancelStandaloneExecution(input,'s','revision')).resolves.toBe('cancelled');
  expect(supabaseAdmin.rpc).toHaveBeenCalledWith('cancel_assistant_plan_execution',expect.objectContaining({p_summary:progress.summary}));
});