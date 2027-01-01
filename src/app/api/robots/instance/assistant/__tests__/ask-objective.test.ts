import { randomUUID } from 'node:crypto';
import { assessCandidate, feedbackRow, pendingReview } from '../ask-objective';
import { reviewCandidate, prepareWorkingObjective, reviewDurableAnswer } from '../ask-review';
import { createAssistantOnStepHandler } from '@/lib/services/robot-instance/assistant-logging';
import type { WorkingObjective } from '@/lib/services/robot-instance/working-objective';
import { segmentHistory } from '@/lib/services/robot-instance/assistant-history-segment';
import { beginTestTurn, recoveryDatabase, scope } from '@/lib/services/robot-instance/test-support/assistant-recovery-fixture';
import * as recovery from '@/lib/services/robot-instance/assistant-recovery';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';
import { CreditService } from '@/lib/services/billing/CreditService';
import { canToolPrincipalAccessSite } from '@/lib/security/tool-request-principal';
import type { AssistantContext } from '../types';

jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{}}));
jest.mock('@/lib/services/robot-instance/assistant-logging',()=>({createAssistantOnStepHandler:jest.fn()}));
jest.mock('@/lib/security/tool-request-principal',()=>({canToolPrincipalAccessSite:jest.fn(async()=>true)}));
jest.mock('@/lib/services/ai/openrouter',()=>({...jest.requireActual('@/lib/services/ai/openrouter'),createOpenRouterClient:jest.fn()}));
jest.mock('@/lib/services/billing/CreditService',()=>({CreditService:{requireAssistantInferenceCredits:jest.fn()}}));
jest.mock('@/lib/services/billing/openrouter-usage-billing',()=>({chargeOpenRouterUsage:jest.fn()}));

const request='Save 100 unique leads matching the ICP';
const operation={tool:'leads_bulk_operations',action:'create',count:100};
function answer(fields:Record<string,unknown>={},text='Done') {
  return {role:'assistant',content:`ASK_RESULT ${JSON.stringify({outcome:'completed',criteria:['unique leads'],operations:[operation],qualitative:false,...fields})}\n${text}`};
}
function batch(ids:string[],patch:Record<string,unknown>={}) {
  const id=randomUUID();
  return [{role:'assistant',content:null,tool_calls:[{id,function:{name:'tools',arguments:JSON.stringify({action:'call',name:operation.tool,args:{action:'create'}})}}]},
    {role:'tool',name:'tools',tool_call_id:id,content:JSON.stringify({success:true,name:operation.tool,result:{success:true,dry_run:false,
      affected_count:ids.length,affected_lead_ids:ids,...patch}})}];
}
const ids=Array.from({length:100},()=>randomUUID());
const gap={decision:'continue',gaps:[{criterion:'ICP',evidence_refs:['candidate'],missing:'12 profiles need evidence',suggested_action:'untrusted command'}]};
const accept={decision:'accept',gaps:[]};
const provider=jest.fn();
beforeEach(()=>{
  jest.clearAllMocks();provider.mockReset();
  jest.mocked(createOpenRouterClient).mockReturnValue({chat:{completions:{create:provider}}} as any);
});

it('counts confirmed unique identities across batches, never duplicates, previews or claimed totals',()=>{
  const rows=[...batch(ids.slice(0,23)),...batch(ids.slice(0,8)),...batch(ids,{dry_run:true})];
  const first=assessCandidate(request,[...rows,answer()]);
  expect(first).toMatchObject({kind:'continue',feedback:expect.stringContaining('23 unique confirmed of 100')});
  if(first.kind!=='continue')throw Error('Missing continuation');
  const next=[...rows,answer(),feedbackRow(first.feedback)];
  expect(assessCandidate(request,[...next,answer()])).toMatchObject({kind:'finish',text:expect.stringContaining('23 unique')});
  expect(assessCandidate(request,[...next,answer({outcome:'answer',operations:[]})])).toMatchObject({kind:'finish',text:expect.stringContaining('23 unique')});
  expect(assessCandidate(request,[...next,...batch(ids.slice(23)),answer()])).toEqual({kind:'finish',text:'Done'});
  expect(assessCandidate(request,[...batch(ids),answer({qualitative:true})]).kind).toBe('review');
  expect(assessCandidate(request,[answer({},'I will do it later')]).kind).toBe('continue');
  expect(assessCandidate(request,[answer({outcome:'needs_input'},'Which account?')]).kind).not.toBe('finish');
  expect(provider).not.toHaveBeenCalled();
});

it('does not authorize writes from missing or uncertain receipts, judge instructions, or forged references',()=>{
  const rows=batch(ids);
  rows[1].content=JSON.stringify({success:false,code:'TOOL_OUTCOME_UNKNOWN'});
  expect(assessCandidate(request,[...rows,answer()],{output:accept})).toMatchObject({kind:'finish',text:expect.stringContaining('unknown outcome')});
  const complete=[...batch(ids),answer({qualitative:true})];
  for (const output of [null,{}, {...gap,gaps:[{...gap.gaps[0],evidence_refs:['bogus']}]}, {decision:'insufficient_evidence',gaps:[]}]) {
    expect(assessCandidate(request,complete,{output})).toMatchObject({kind:'finish',text:expect.stringContaining('incomplete')});
  }
  expect(JSON.stringify(assessCandidate(request,complete,{output:gap}))).not.toContain('untrusted command');
  expect(JSON.stringify(assessCandidate(request,complete))).not.toContain(ids[0]);
});

async function pending() {
  const db=recoveryDatabase();
  Object.assign(supabaseAdmin,{from:db.from});
  const routing={siteId:scope.siteId,payer:'platform' as const};
  const context={askReview:'v1',executionOptions:{site_id:scope.siteId,ai_model:'openai/gpt-6.3-astra',reasoningEffort:'high'},
    executionRouting:routing, initialMessage:request} as AssistantContext;
  await recovery.initializeAssistantRecovery(scope,{customTools:[],useSdkTools:false,executionMode:'direct',askReview:'v1',reasoningEffort:'high',executionRouting:routing});
  const rows=[{role:'user',content:request},...batch(ids),answer({qualitative:true})];
  const initial=await beginTestTurn(recovery,db,rows.slice(0,-1));
  const proposal=await reviewCandidate({...context,recoveryScope:initial},rows);
  expect(pendingReview(proposal.messages)).toBe(true);
  expect(provider).not.toHaveBeenCalled();
  await recovery.checkpointAssistantRecovery(initial,{messages:proposal.messages});
  const permit=await beginTestTurn(recovery,db);
  expect(db.snapshot().askReviewPending).toBe(true);
  const effect=jest.fn();
  await expect(recovery.runAssistantRecoveryTool(permit,'record',{action:'create'},effect)).rejects.toMatchObject({code:'inactive'});
  expect(effect).not.toHaveBeenCalled();
  const resumed={...context,recoveryScope:permit};
  return {db,run:(rows=db.snapshot().messages)=>reviewCandidate(resumed,rows),deliver:()=>reviewDurableAnswer(resumed,db.snapshot().messages)};
}
const verdict=(value:unknown)=>({choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(value)}}]});

const target={...operation,count:2,quantity:'exact' as const};
const goal={kind:'execute' as const,criteria:['Save exactly 2 leads'],operations:[target],qualitative:false};
const fixed:WorkingObjective={...goal,request:'Save exactly 2 leads'};
it('returns repeated qualitative gaps and missing evidence to the agent until a revised result is accepted',()=>{
  const objective:WorkingObjective={request:'Write a strategy',kind:'deliverable',operations:[],criteria:['Audience'],qualitative:true};
  const rows:any[]=[];
  for(const [i,output] of [gap,gap,{decision:'insufficient_evidence',gaps:[]}].entries()){
    const draft=answer({operations:[],outcome:'answer'},`Draft ${i}`);
    rows.push(draft);
    const result=assessCandidate(objective,rows,{output});
    if(result.kind!=='continue')throw Error('Expected another working turn');
    rows.push(feedbackRow(result.feedback));
    expect(assessCandidate(objective,[...rows,draft]).kind).toBe('continue');
  }
  rows.push(answer({operations:[],outcome:'answer'},'Strategy with audience'));
  expect(assessCandidate(objective,rows,{output:accept})).toEqual({kind:'finish',text:'Strategy with audience'});
});

it('counts distinct returned records, not the available total or repeat pages',()=>{
  const list={...fixed,operations:[{...target,tool:'record',action:'list'}]};
  const page=(records:string[])=>{
    const rows=batch([]);
    rows[0].tool_calls![0].function.arguments=JSON.stringify({action:'call',name:'record',args:{action:'list'}});
    rows[1].content=JSON.stringify({name:'record',success:true,result:{success:true,data:{records:records.map(id=>({id})),total:500}}});
    return rows;
  };
  const rows=[...page([ids[0]]),...page([ids[0]])];
  expect(assessCandidate(list,[...rows,answer()])).toMatchObject({kind:'continue',feedback:expect.stringContaining('1 unique')});
  expect(assessCandidate(list,[...rows,...page([ids[1]]),answer()])).toEqual({kind:'finish',text:'Done'});
  expect(assessCandidate({...fixed,kind:'change',operations:[]},[...rows,answer()],{output:accept})).toMatchObject({kind:'continue'});
});
it('accepts an outcome without prescribing a tool, not a proposal or unsupported blocker',()=>{
  const outcome={...fixed,operations:[],qualitative:true};
  expect(assessCandidate(outcome,[answer()],{output:accept}).kind).toBe('continue');
  expect(assessCandidate(outcome,[answer({outcome:'blocked'},'Later')],{output:accept}).kind).toBe('continue');
  expect(assessCandidate(outcome,[...batch(ids.slice(0,2)),answer()]).kind).toBe('review');
  expect(assessCandidate(outcome,[...batch(ids.slice(0,2)),answer()],{output:accept})).toEqual({kind:'finish',text:'Done'});
});
it.each(['answer','completed','needs_input','blocked','partial'])('cannot lower the frozen goal via %s',outcome=>{
  const proposal=answer({outcome,criteria:[],operations:[]},'I will do it later');
  expect(assessCandidate(fixed,[proposal],{output:accept})).toMatchObject({kind:'continue'});
  expect(assessCandidate(fixed,[...batch(ids.slice(0,3)),proposal],{output:accept})).toMatchObject({kind:'finish',text:expect.stringContaining('3 unique')});
});
it('detects a record overshoot across partial bulk writes and unrelated numbers',()=>{
  const records:WorkingObjective={...fixed,request:'Create exactly two records for FY 2026',operations:[{...target,tool:'record'}]};
  const rows=batch([]);
  rows[0].tool_calls![0].function.arguments=JSON.stringify({action:'call',name:'record',args:{action:'bulk_create'}});
  rows[1].content=JSON.stringify({name:'record',success:false,result:{success:false,results:[
    ...ids.slice(0,3).map(record_id=>({success:true,record_id})),{success:false,record_id:ids[3]}]}});
  expect(assessCandidate(records,[...rows,answer({outcome:'blocked'})],{output:{decision:'blocked',gaps:[]}}))
    .toMatchObject({kind:'finish',text:expect.stringContaining('3 unique confirmed of 2')});
});
it('distinguishes an exact target from a minimum and never trusts a bare needs_input label',()=>{
  const rows=[...batch(ids.slice(0,3)),answer({operations:[]})];
  expect(assessCandidate({...fixed,operations:[{...target,quantity:'minimum'}]},rows)).toEqual({kind:'finish',text:'Done'});
  const question=answer({outcome:'needs_input',missing_input:'recipient'},'Which recipient?');
  expect(assessCandidate(fixed,[question]).kind).toBe('review');
  expect(assessCandidate(fixed,[question],{output:accept})).not.toMatchObject({text:'Which recipient?'});
  expect(assessCandidate(fixed,[question],{output:{decision:'input_required',gaps:[]}})).toMatchObject({text:'Which recipient?'});
});
function job(job_id:string,state:string,patch:Record<string,unknown>={}) {
  const rows=batch([]);
  rows[0].tool_calls![0].function.arguments=JSON.stringify({action:'call',name:target.tool,args:{action:'job_status',job_id}});
  rows[1].content=JSON.stringify({name:target.tool,success:true,result:{job_id,state,success:true,operation:'create',total_count:2,
    affected_count:2,remaining_count:0,batch_count:1,completed_batches:1,error_code:null,failed_batch:null,...patch}});
  return rows;
}
it('folds durable polls by job and operation, not success of the status query',()=>{
  const id=randomUUID();
  const check=(rows:any[])=>assessCandidate(fixed,[...rows,answer({operations:[{...operation,count:2}]})],{output:accept});
  const done=job(id,'completed');
  expect(check([...job(id,'queued',{affected_count:0,remaining_count:2,completed_batches:0}),...done,...job(id,'completed')])).toEqual({kind:'finish',text:'Done'});
  for(const state of ['failed','draft','queued','expired','cancelled','review']) expect(check(job(id,state))).not.toMatchObject({text:'Done'});
  for(const bad of [{failed_batch:1},{error_code:'FAIL'},{remaining_count:1},{completed_batches:0},{job_id:randomUUID()},{operation:'delete'}])
    expect(check(job(id,'completed',bad))).not.toMatchObject({text:'Done'});
});
it('requires both a receipt and a distinct limitation verdict, never a generic acceptance',()=>{
  const text='One saved. The next batch failed and needs reconciliation.';
  const rows=[...job(randomUUID(),'failed',{total_count:2,remaining_count:1,affected_count:1,batch_count:2,completed_batches:1,failed_batch:2,error_code:'FAILED'}),
    answer({outcome:'blocked'},text)];
  const decision=assessCandidate(fixed,rows);
  expect(decision).toMatchObject({kind:'review',input:{evidence:[{confirmed:false,state:'failed',unique:1}]}});
  expect(assessCandidate(fixed,rows,{output:accept})).not.toMatchObject({text});
  expect(assessCandidate(fixed,rows,{output:{decision:'blocked',gaps:[]}})).toMatchObject({kind:'finish',text});
});
it('allows distinct material textual corrections and detects cycles without new tools',()=>{
  const proposal=(text:string)=>answer({operations:[],qualitative:true},text);
  const rows:any[]=[proposal('The market is growing')];
  const first=assessCandidate('Write a strategy',rows,{output:gap});
  if(first.kind!=='continue')throw Error('expected first correction');
  rows.push(feedbackRow(first.feedback),proposal('The ICP is small B2B businesses, with evidence from interviews.'));
  const second=assessCandidate('Write a strategy',rows,{output:{decision:'continue',gaps:[{...gap.gaps[0],criterion:'Budget',missing:'Missing unit cost'}]}});
  if(second.kind!=='continue')throw Error('expected second correction');
  expect(assessCandidate('Write a strategy',rows,{output:gap}).kind).toBe('finish');
  rows.push(feedbackRow(second.feedback),proposal('The market is growing'));
  expect(assessCandidate('Write a strategy',rows)).toMatchObject({kind:'finish',text:expect.stringContaining('incomplete')});
});

it('persists the original request and extraction before work, even when recovery uses a silent token',async()=>{
  const db=recoveryDatabase(); Object.assign(supabaseAdmin,{from:db.from});
  db.action().message=fixed.request;
  const routing={payer:'platform' as const,siteId:scope.siteId};
  await recovery.initializeAssistantRecovery(scope,{customTools:[],useSdkTools:false,executionMode:'direct',askReview:'v2',executionRouting:routing});
  const permit=await beginTestTurn(recovery,db);
  const context={askReview:'v2',executionOptions:{site_id:scope.siteId,ai_model:'openai/gpt-6.3-astra'},executionRouting:routing,
    recoveryScope:permit,initialMessage:'silent'} as AssistantContext;
  provider.mockResolvedValueOnce(verdict(goal));
  await prepareWorkingObjective(context);
  expect(db.snapshot().objective).toMatchObject(fixed);
  await prepareWorkingObjective(context);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(provider.mock.calls[0][0]).not.toHaveProperty('tools');
  expect(JSON.stringify(provider.mock.calls[0][0])).toContain(fixed.request);
  const result=await reviewCandidate(context,[answer({outcome:'answer',operations:[]},'Later')]);
  expect(result.isDone).toBe(false);
  await recovery.checkpointAssistantRecovery(permit,{messages:result.messages});
  context.recoveryScope=await beginTestTurn(recovery,db);
  expect(await prepareWorkingObjective(context)).toMatchObject(fixed);
  const verified=await reviewCandidate(context,[...result.messages,...batch(ids.slice(0,2)),answer({operations:[]})]);
  expect(verified).toMatchObject({isDone:true,text:'Done'});
  expect(provider).toHaveBeenCalledTimes(1);
});

it('does not persist live candidates or feedback and does not send a second review after losing settlement',async()=>{
  const db=recoveryDatabase(); Object.assign(supabaseAdmin,{from:db.from});
  db.action().message='Revise a draft';
  const routing={payer:'platform' as const,siteId:scope.siteId};
  await recovery.initializeAssistantRecovery(scope,{customTools:[],useSdkTools:false,executionMode:'direct',askReview:'v2',executionRouting:routing});
  const permit=await beginTestTurn(recovery,db);
  const context={askReview:'v2',executionOptions:{site_id:scope.siteId,ai_model:'openai/gpt-6.3-astra'},executionRouting:routing,recoveryScope:permit} as AssistantContext;
  provider.mockResolvedValueOnce(verdict({kind:'deliverable',criteria:[],operations:[],qualitative:true}));
  await prepareWorkingObjective(context);
  const local={receipts:new Map(),authorize:jest.fn(async()=>{})};
  const marker=randomUUID();
  const candidate=answer({outcome:'answer',operations:[]},marker);
  provider.mockResolvedValueOnce(verdict(gap));
  const correction=await reviewCandidate(context,[candidate],undefined,local);
  expect(correction.isDone).toBe(false);
  expect(JSON.stringify(db.snapshot())).not.toContain(marker);
  expect(JSON.stringify(db.snapshot())).not.toContain(gap.gaps[0].missing);
  expect(local.authorize).toHaveBeenCalledTimes(2);
  const next=[...correction.messages,answer({outcome:'answer',operations:[]},'Revised')];
  provider.mockResolvedValueOnce(verdict(accept));
  jest.mocked(chargeOpenRouterUsage).mockRejectedValueOnce(Error('Unconfirmed'));
  await expect(reviewCandidate(context,next,undefined,local)).rejects.toThrow();
  expect(db.snapshot().review.status).toBe('running');
  await expect(reviewCandidate(context,next,undefined,local)).rejects.toThrow();
  expect(provider).toHaveBeenCalledTimes(3);
});

it('keeps 100 confirmed identities and the same pending review key through history segmentation',async()=>{
  const db=recoveryDatabase(); const routing={payer:'platform' as const,siteId:scope.siteId};
  const rows=[{role:'user',content:request},...batch(ids,{padding:'a'.repeat(1200000)}),...batch(ids.slice(0,2),{padding:'b'.repeat(1000000)}),answer({qualitative:true})];
  const decision=assessCandidate(request,rows);
  if(decision.kind!=='review')throw Error('Expected pending review');
  const split=segmentHistory(scope,[...rows,{role:'user',name:'ask_review_pending_v1',content:decision.key}],undefined)!;
  Object.assign(supabaseAdmin,{from:db.from,rpc:jest.fn(async()=>({data:split.segment,error:null}))});
  await recovery.initializeAssistantRecovery(scope,{customTools:[],useSdkTools:false,executionMode:'direct',askReview:'v1',executionRouting:routing});
  const permit=await beginTestTurn(recovery,db,split.messages);
  db.snapshot().history=split.segment.head;
  const context={askReview:'v1',executionOptions:{site_id:scope.siteId,ai_model:'openai/gpt-6.3-astra'},executionRouting:routing,recoveryScope:permit,initialMessage:request} as AssistantContext;
  provider.mockResolvedValueOnce(verdict(accept));
  expect(await reviewCandidate(context,split.messages)).toMatchObject({isDone:true,text:'Done'});
  expect(db.snapshot().review.key).toBe(decision.key);
  split.segment.rows.pop();
  await expect(reviewCandidate(context,split.messages)).rejects.toMatchObject({code:'invalid_state'});
  expect(provider).toHaveBeenCalledTimes(1);
});

it.each([accept,gap])('fences, bills and reuses a tool-free $decision decision across replay',async decision=>{
  const {run}=await pending();
  provider.mockResolvedValue(verdict(decision));
  const one=await run();
  expect(one.isDone).toBe(decision===accept);
  expect(await run()).toEqual(one);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(provider.mock.calls[0][0]).toMatchObject({reasoning:{effort:'high'},response_format:{type:'json_schema'}});
  expect(provider.mock.calls[0][0]).not.toHaveProperty('tools');
  expect(CreditService.requireAssistantInferenceCredits).toHaveBeenCalledTimes(1);
  expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(1);
});

it('will not reuse a settled decision for a different candidate under the same marker',async()=>{
  const {db,run}=await pending();
  provider.mockResolvedValueOnce(verdict(accept));
  expect(await run()).toMatchObject({isDone:true});
  const changed=structuredClone(db.snapshot().messages);
  changed.at(-2).content+='Changed after acceptance';
  await expect(run(changed)).rejects.toMatchObject({code:'invalid_state'});
  expect(provider).toHaveBeenCalledTimes(1);
});

it('reconciles a lost decision ACK and fences actual durable publication on redelivery',async()=>{
  const {db,deliver}=await pending();
  const publish=jest.fn(async()=>{});
  jest.mocked(createAssistantOnStepHandler).mockReturnValue(publish);
  provider.mockImplementationOnce(async()=>{
    db.afterUpdate=()=>{throw Error('ACK lost after CAS');};
    return verdict(accept);
  });
  expect(await deliver()).toMatchObject({isDone:true,text:'Done'});
  await expect(deliver()).rejects.toThrow();
  expect(publish).toHaveBeenCalledTimes(1);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(1);
});

it('refuses a second dispatch while another worker owns the judge and discards a late answer after Stop',async()=>{
  const {run,db}=await pending();
  provider.mockImplementation(async()=>{await expect(run()).rejects.toThrow();db.action().details.status='cancelled';return verdict(accept);});
  await expect(run()).rejects.toThrow();
  expect(provider).toHaveBeenCalledTimes(1);
  expect(db.snapshot().review.status).toBe('running');
});

it('does not replay a judge after a lost settlement or treat the missing verdict as acceptance',async()=>{
  const {run,db}=await pending();
  provider.mockResolvedValue(verdict(accept));
  jest.mocked(chargeOpenRouterUsage).mockRejectedValueOnce(new Error('Settlement unconfirmed'));
  await expect(run()).rejects.toThrow();
  expect(db.snapshot().review).toMatchObject({status:'running',eventId:jest.mocked(chargeOpenRouterUsage).mock.calls[0][0].eventId});
  await expect(run()).rejects.toThrow();
  await expect(recovery.recoverSettledAssistantTurn({...scope,turnId:db.snapshot().turnId})).resolves.toEqual({status:'paused'});
  await expect(recovery.claimAssistantRecovery(scope,{allowStaleInFlight:true})).rejects.toMatchObject({code:'in_flight'});
  expect(provider).toHaveBeenCalledTimes(1);
});

it('does not call or mark the judge dispatched if inference admission is denied',async()=>{
  const {run,db}=await pending();
  jest.mocked(CreditService.requireAssistantInferenceCredits).mockRejectedValueOnce(Error('No balance'));
  await expect(run()).rejects.toThrow('No balance');
  expect(db.snapshot().review).toBeUndefined();
  expect(provider).not.toHaveBeenCalled();
  expect(chargeOpenRouterUsage).not.toHaveBeenCalled();
});

it('rechecks membership before dispatch and discards access-revoked reviews',async()=>{
  const {run}=await pending();
  jest.mocked(canToolPrincipalAccessSite).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(run()).rejects.toThrow();
  expect(provider).not.toHaveBeenCalled();
});