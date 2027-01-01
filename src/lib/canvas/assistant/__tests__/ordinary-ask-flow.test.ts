import './ordinary-ask-dependencies';
import { exerciseEditorSpeech } from './ordinary-ask-speech';
import * as recoveryStore from '@/lib/services/robot-instance/assistant-recovery-store';
import * as askReview from '@/app/api/robots/instance/assistant/ask-review';
import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { start } from 'workflow/api';
import { createClient } from '@supabase/supabase-js';
import { POST } from '@/app/api/robots/instance/assistant/route';
import { initializeAssistantRecovery, markAssistantRecoveryInFlight, checkpointAssistantRecovery } from '@/lib/services/robot-instance/assistant-recovery';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { insertUserActionLog, setUserMessageStatus } from '@/app/api/robots/instance/assistant/user-message-log';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';
import { CreditService } from '@/lib/services/billing/CreditService';
import { InsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { askStorage, digest } from './ordinary-ask-storage';
import { CanvasBrandKit } from '../brand-kit';
import { ScreenError } from '../contract';
import { AIAgentExecutor } from '@/lib/custom-automation/ai-agent-executor';
import * as agentBinding from '@/app/api/robots/instance/assistant/direct-agent-step';
import * as privateAnswers from '@/lib/services/robot-instance/owner-connector-answer';
import { assertStandby, observeDispatches, assistantModel, nativeBatch } from './ordinary-ask-model';

// Real admission, stream, executor, host router, argument checking and operation handlers.
// No live database, provider, status telemetry or billing.
const env = process.env, siteId=randomUUID(), instanceId=randomUUID();
let db: ReturnType<typeof askStorage>;
const provider = jest.fn();
const wakeUp = jest.fn();
const permits: string[] = [];
beforeEach(()=>{
  process.env = {...env,NEXT_PUBLIC_SUPABASE_URL:'https://db.example.invalid',NEXT_PUBLIC_SUPABASE_ANON_KEY:`sb_publishable_${randomBytes(24).toString('base64url')}`};
  jest.clearAllMocks(); provider.mockReset();
  (start as jest.Mock).mockResolvedValue({runId:randomUUID(),wakeUp});
  permits.length = 0;
  jest.mocked(markAssistantRecoveryInFlight).mockImplementation(async () => {
    const turnId = randomUUID(); permits.push(turnId); return {status:'begun',turnId};
  });
  jest.mocked(initializeAssistantRecovery).mockResolvedValue(randomUUID());
  jest.mocked(checkpointAssistantRecovery).mockImplementation(async (_scope,_messages,ack) => { ack?.(randomUUID()); return 'saved'; });
  jest.spyOn(globalThis,'fetch').mockRejectedValue(Error('Unexpected network access'));
  db=askStorage(siteId,instanceId);
  Object.assign(supabaseAdmin,db.ordinary);
  (createClient as jest.Mock).mockImplementation(db.client);
  (createOpenRouterClient as jest.Mock).mockReturnValue({chat:{completions:{create:provider}}});
  (insertUserActionLog as jest.Mock).mockImplementation(db.insertAction);
  // Transport fixtures count executor calls separately from structured admission.
  // Objective scenarios below restore the real admission and review paths.
  jest.spyOn(askReview,'prepareWorkingObjective').mockImplementation(async context=>({
    kind:'answer',request:context.initialMessage,criteria:[],operations:[],qualitative:false,
  }));
  jest.spyOn(askReview,'reviewCandidate').mockImplementation(async (_context,messages)=>({
    isDone:true,text:messages.at(-1).content,messages,
  }));
});
afterEach(()=>{process.env=env;jest.restoreAllMocks();});

async function ask(message: string, token:string|null=db.token, requestId=randomUUID(), reasoning_effort?:string) {
  return POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{method:'POST',
    headers:token?{Authorization:`Bearer ${token}`}:{},
    body:JSON.stringify({instance_id:instanceId,site_id:siteId,request_id:requestId,message,reasoning_effort})}));
}

function objectiveReply(request:string,kind:string,operations:unknown[]=[],qualitative=false) {
  jest.mocked(askReview.prepareWorkingObjective).mockRestore();
  jest.mocked(askReview.reviewCandidate).mockRestore();
  let saved:any={version:1,revision:randomUUID(),execution:{askReview:'v2',executionMode:'direct',customTools:[],useSdkTools:false},
    inFlight:true,inFlightKind:'turn',messages:[],respawnCount:0};
  jest.spyOn(recoveryStore,'readRecovery').mockImplementation(async scope=>({message:request,details:{},snapshot:{...saved,turnId:scope.turnId}}));
  jest.spyOn(recoveryStore,'compareAndSwap').mockImplementation(async (_scope,_active,next)=>saved=next);
  jest.spyOn(recoveryStore,'persistCheckpoint').mockImplementation(async (_scope,_active,next)=>{saved=next.assistant_recovery;});
  provider.mockImplementationOnce(async()=>{
    expect(saved.objective.status).toBe('running');
    return {choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify({kind,operations,criteria:[],qualitative})}}]};
  });
  return ()=>saved;
}

it.each(['low','medium','high'])('propagates %s through the real Ask executor, no judge on a simple answer',async level=>{
  const saved=objectiveReply('What is a CRM?','answer');
  provider.mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',
    content:'ASK_RESULT {"outcome":"answer","qualitative":false,"criteria":[],"operations":[]}\nDefinition.'}}]});
  const response=await ask('What is a CRM?',db.token,randomUUID(),level);
  const wire=await response.text();
  expect(response.headers.get('X-Ask-Effort-Supported')).toBe('true');
  expect(wire).toContain('Definition.');
  expect(wire).not.toContain('ASK_RESULT');
  expect(provider).toHaveBeenCalledTimes(2);
  expect(saved().objective).toMatchObject({status:'ready',kind:'answer'});
  expect(provider.mock.calls[0][0]).not.toHaveProperty('tools');
  expect(provider.mock.calls[1][0].reasoning).toEqual({effort:level});
  expect(provider.mock.calls[0][0].reasoning).toEqual({effort:level});
  expect(jest.mocked(initializeAssistantRecovery).mock.calls[0][1]).toMatchObject({askReview:'v2',reasoningEffort:level});
});

it('checkpoints an unsupported promise and never delivers another promise disguised as a clarification',async()=>{
  objectiveReply('Create 3 records','execute',[{tool:'record',action:'create',count:3,quantity:'exact'}]);
  const completion=(outcome:string,text:string)=>({choices:[{finish_reason:'stop',message:{role:'assistant',content:
    `ASK_RESULT ${JSON.stringify({outcome,qualitative:false,criteria:[],operations:[{tool:'record',action:'create',count:3}]})}\n${text}`}}]});
  provider.mockResolvedValueOnce(completion('answer','I will do this later.')).mockResolvedValueOnce(completion('needs_input','I will definitely do this later.'))
    .mockResolvedValueOnce(nativeBatch(['record',{action:'list'}]));
  const now=Date.now();
  const clock=jest.spyOn(Date,'now').mockReturnValue(now);
  const checkpoint=jest.mocked(checkpointAssistantRecovery);
  checkpoint.mockImplementation(async (_scope,_rows,ack)=>{
    if(checkpoint.mock.calls.length===2)clock.mockReturnValue(now+610_000);
    ack?.(randomUUID());return 'saved';
  });
  const wire=await (await ask('Create 3 records')).text();
  expect(wire).toContain('event: continuing');
  expect(wire).not.toContain('Verification incomplete');
  expect(wire).not.toContain('later');
  expect(provider).toHaveBeenCalledTimes(4);
  expect(provider.mock.calls[2][0].messages.at(-1).content).toContain('0 unique confirmed of 3');
  expect(provider.mock.calls[3][0].messages.at(-1).content).toContain('0 unique confirmed of 3');
  expect(permits).toHaveLength(3);
  expect(checkpointAssistantRecovery).toHaveBeenCalledTimes(3);
  expect(setUserMessageStatus).not.toHaveBeenCalled();
});

const finalAnswer=(text:string)=>({choices:[{finish_reason:'stop',message:{role:'assistant',content:
  `ASK_RESULT {"outcome":"completed","criteria":[],"operations":[],"qualitative":false}\n${text}`}}]});
const verdict=(missing?:string)=>({choices:[{finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(missing?
  {decision:'continue',gaps:[{criterion:'Headline',missing,evidence_refs:['request'],suggested_action:'Review the draft'}]}:
  {decision:'accept',gaps:[]})}}]});

it('describing a resource cannot relax a non-resource objective or publish an unsupported success',async()=>{
  const request='Create three records.';
  objectiveReply(request,'change',[{tool:'record',action:'create',count:3,quantity:'exact'}]);
  const describe=nativeBatch(['read_canvas',{}]);
  describe.choices[0].message.tool_calls[0].function.arguments=JSON.stringify({action:'describe',name:'read_canvas'});
  provider.mockResolvedValueOnce(describe).mockResolvedValueOnce(finalAnswer('Created all three.'))
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:
      'ASK_RESULT {"outcome":"needs_input","missing_input":"record names","criteria":[],"operations":[],"qualitative":false}\nWhat are their names?'}}]})
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'{"decision":"input_required","gaps":[]}'}}]});
  const wire=await (await ask(request)).text();
  expect(wire).toContain('What are their names?');expect(wire).not.toContain('Created all three.');
  expect(wire).toContain('"objective_outcome":"needs_input"');
  expect(provider.mock.calls[3][0].messages.at(-1).content).toContain('0 unique confirmed of 3');
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
});

it('uses the common judge to correct an already saved revision without checkpointing private content',async()=>{
  const request='Reintenta con las instrucciones anteriores.';
  db.history.push(`Edit ${db.title} and add the headline Agent OS.`);
  const saved=objectiveReply(request,'change',[],true);
  const title='<div class="cv-layer cv-text" data-layer-id="headline">CRM</div>';
  provider.mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}]))
    .mockResolvedValueOnce(nativeBatch(['read_canvas',{canvas_id:db.canvas}]))
    .mockResolvedValueOnce(finalAnswer('Already saved.'))
    .mockResolvedValueOnce(nativeBatch(['write_on_canvas',{action:'patch',canvas_id:db.canvas,expected_version:1,
      changes:[{old_text:'</main>',new_text:title+'</main>'}]}]))
    .mockResolvedValueOnce(finalAnswer('The headline is CRM.'))
    .mockResolvedValueOnce(verdict('The requested headline is Agent OS, not CRM.'))
    .mockResolvedValueOnce(nativeBatch(['read_canvas',{canvas_id:db.canvas,version:2}]))
    .mockResolvedValueOnce(nativeBatch(['write_on_canvas',{action:'patch',canvas_id:db.canvas,expected_version:2,
      changes:[{old_text:'CRM',new_text:'Agent OS'}]}]))
    .mockResolvedValueOnce(finalAnswer('Edición verificada.')).mockResolvedValueOnce(verdict());
  const wire=await (await ask(request)).text();
  expect(wire).toContain('Edición verificada.');expect(wire).toContain('resource_receipt');
  expect(wire).toContain('"objective_outcome":"satisfied"');
  expect(wire).not.toMatch(/ASK_RESULT|headline is CRM|Already saved/);expect(wire).toContain('"version":3');
  expect(provider).toHaveBeenCalledTimes(11);
  expect(provider.mock.calls[4][0].messages.at(-1).content).toContain('No confirmed change');
  expect(JSON.parse(provider.mock.calls[0][0].messages.find((m:any)=>m.role==='user').content)).toEqual({request,prior:db.history.slice(0,1)});
  for(const i of [6,10]){
    const payload=provider.mock.calls[i][0];
    expect(payload.tools).toBeUndefined();
    const facts=JSON.parse(payload.messages.find((m:any)=>m.role==='user').content);
    expect(facts.evidence.at(-1)).toMatchObject({action:'patch',effect:'write',changed:true,confirmed:true,revision:i===6?2:3});
    expect(facts.constraints).toEqual(['write_on_canvas.patch: 1 unique confirmed']);
    expect(payload.provider.allow_fallbacks).toBe(false);
    for(const value of [db.canvas,db.token,db.sourceMarker,title])expect(JSON.stringify(payload)).not.toContain(value);
  }
  expect(provider.mock.calls[7][0].messages.at(-1).content).toContain('Agent OS, not CRM');
  expect(provider.mock.calls[7][0].tools.length).toBeGreaterThan(0);
  expect(saved().objective.status).toBe('ready');
  expect(db.versions).toHaveLength(3);expect(db.versions[2]).toContain('>Agent OS</div>');
  expect(db.rpc.mock.calls.filter(([n])=>n==='write_native_canvas')).toHaveLength(2);
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
  expect(JSON.stringify([saved(),db.published.mock.calls])).not.toContain(db.sourceMarker);
});

it.each(['batch','single'])('keeps the agent and sibling tools active after an uncertain private %s copy',async mode=>{
  db.state.canCreate=true;
  const request='Edit my presentation using the brand kit.';
  objectiveReply(request,'change',[],true);
  jest.spyOn(CanvasBrandKit.prototype,'canPrepare','get').mockReturnValue(true);
  const batch={operation:'prepare_batch',resources:['brand:logo']};
  const first=mode==='batch'?batch:{operation:'copy_to_private_canvas_library',resource:'brand:logo'};
  const partial={saved:false,status:'partial',items:[],created:0,reused:0,unavailable:[],unconfirmed:['brand:logo'],remaining:[]};
  const copy=jest.spyOn(CanvasBrandKit.prototype,'prepare').mockImplementationOnce(async()=>{
    if(mode==='single')throw new ScreenError('asset_prepare_unconfirmed');
    return partial;
  }).mockResolvedValueOnce({...partial,status:'ready',unconfirmed:[],created:1});
  const second={...batch,new_copy:true};
  provider.mockResolvedValueOnce(nativeBatch(['prepare_canvas_asset',first],['list_canvases',{}]))
    .mockResolvedValueOnce(nativeBatch(['prepare_canvas_asset',second]))
    .mockResolvedValueOnce(finalAnswer('The asset is ready.'))
    .mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}]))
    .mockResolvedValueOnce(nativeBatch(['read_canvas',{canvas_id:db.canvas}]))
    .mockResolvedValueOnce(nativeBatch(['write_on_canvas',{action:'patch',canvas_id:db.canvas,expected_version:1,
      changes:[{old_text:'</main>',new_text:'<div class="cv-layer cv-text" data-layer-id="name">Makinari</div></main>'}]}]))
    .mockResolvedValueOnce(finalAnswer('Edited.')).mockResolvedValueOnce(verdict());
  const wire=await (await ask(request)).text();
  expect(wire).toContain('resource_receipt');expect(wire).toContain('Edited.');
  expect(wire).not.toContain('The asset is ready.');
  expect(provider.mock.calls[4][0].messages.at(-1).content).toContain('No confirmed change');
  expect(db.versions.at(-1)).toContain('>Makinari</div>');
  expect(copy.mock.calls.map(([input])=>input)).toEqual([first,second]);
  const replies=provider.mock.calls[2][0].messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content));
  expect(replies[0].result).toMatchObject(mode==='batch'?{output:partial}:{error:{code:'asset_prepare_unconfirmed'}});
  expect(replies[1]).toMatchObject({name:'list_canvases',success:true});
  const logs=(db.published.mock.calls.flat(2) as any[]).filter(t=>t.log_type==='tool_call');
  expect(logs.map(row=>row.tool_result.operation_outcome).slice(0,3)).toEqual(['unknown','passed','passed']);
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
});

it('hands off the candidate, not an accepted answer, at the live deadline before charging a judge',async()=>{
  objectiveReply('Propose a growth strategy','deliverable',[],true);
  const now=Date.now();
  const clock=jest.spyOn(Date,'now').mockReturnValue(now);
  provider.mockImplementationOnce(async()=>{
    clock.mockReturnValue(now+610_000);
    return {choices:[{finish_reason:'stop',message:{role:'assistant',content:'ASK_RESULT {"outcome":"answer","criteria":[],"operations":[],"qualitative":true}\nDraft strategy'}}]};
  });
  const wire=await (await ask('Propose a growth strategy')).text();
  expect(wire).toContain('event: continuing');
  expect(wire).not.toContain('Draft strategy');
  const checkpoint=jest.mocked(checkpointAssistantRecovery).mock.calls[0][1];
  expect(checkpoint.requestHandoff).toBe(true);
  expect(checkpoint.messages.at(-1)).toMatchObject({name:'ask_review_pending_v1'});
  expect(provider).toHaveBeenCalledTimes(2);
  expect(setUserMessageStatus).not.toHaveBeenCalled();
});

it.each(['new task','private followup','revoked'])('ordinary Ask with prior private evidence: %s',async mode=>{
  jest.spyOn(agentBinding,'bindDirectPromptAgentStep').mockResolvedValue(true);
  const prior={source_id:randomUUID(),answer:randomUUID(),record_ids:[randomUUID()],connector_ids:[],tool_context:[]};
  const lookup=jest.spyOn(privateAnswers,'loadOwnerConnectorFollowup').mockResolvedValue(mode==='revoked'?{unavailable:true}:prior);
  const read=jest.spyOn(privateAnswers,'loadOwnerAskRecords').mockResolvedValue([]);
  const publish=jest.spyOn(privateAnswers,'publishOwnerConnectorAnswer').mockResolvedValue('Open your answer');
  const follow=mode==='private followup';
  if (follow) provider.mockResolvedValueOnce({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{
    id:randomUUID(),type:'function',function:{name:'continue_private_answer',arguments:'{}'},
  }]}}]});
  else provider.mockResolvedValueOnce(nativeBatch(['list_canvases',{}]));
  provider.mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:follow?prior.answer:'Checked.'}}]});
  const wire=await (await ask(follow?'Explain that report.':'List my presentations.')).text();
  expect(lookup).toHaveBeenCalled();
  expect(wire).toContain(follow?'Open your answer':'Checked.');
  const first=provider.mock.calls[0][0];
  expect(first.tools.some((t:any)=>t.function.name==='continue_private_answer')).toBe(mode!=='revoked');
  expect(JSON.stringify(first)).not.toContain(prior.answer);
  expect(JSON.stringify(first)).not.toContain(prior.source_id);
  expect(read).toHaveBeenCalledTimes(follow?1:0);
  expect(publish).toHaveBeenCalledTimes(follow?1:0);
  expect(provider).toHaveBeenCalledTimes(2);
  expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(2);
  if (follow) {
    expect(JSON.stringify(provider.mock.calls[1][0].messages)).toContain(prior.answer);
    expect(provider.mock.calls[1][0].tools.map((t:any)=>t.function.name)).toEqual(['read_linked_records']);
    expect(db.rpc).not.toHaveBeenCalled();
  } else expect(db.rpc.mock.calls.some(([name])=>name==='canvas_collection')).toBe(true);
  expect(JSON.stringify([wire,db.published.mock.calls])).not.toContain(prior.answer);
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
});

it.each(['read','new draft','repeat','mismatch'])('handles inspection before loading a listed Canvas: %s',async mode=>{
  db.state.canCreate=true;
  db.listing.push({canvas_id:db.canvas,title:db.title,head_version:1});
  const audit=observeDispatches(provider);
  const target={canvas_id:db.canvas,version:1};
  const inspect='inspect_canvas_composition';
  const replies:any[]=[];
  provider.mockImplementation(({messages})=>{
    const last=messages.at(-1);
    if(last.role==='user')return nativeBatch(['list_canvases',{}]);
    const reply=JSON.parse(last.content);replies.push(reply);
    if(reply.name==='list_canvases')return nativeBatch([inspect,target]);
    if(replies.length===2 && reply.result?.error?.code==='canvas_review_read_required'){
      if(mode==='new draft')return nativeBatch([inspect,{html:'<main class="cv-stage" data-cv-runtime="1" data-width="640" data-height="480" data-duration-ms="5000"><b>New storyboard</b></main>'}]);
      return nativeBatch([mode==='repeat'?inspect:'read_canvas',target]);
    }
    if(mode==='repeat' && replies.length===3 && reply.result?.error?.code==='canvas_review_read_required')return nativeBatch(['read_canvas',target]);
    if(reply.name==='read_canvas')return nativeBatch([inspect,{...target,version:mode==='mismatch'?2:1}]);
    return {choices:[{finish_reason:'stop',message:{role:'assistant',content:'Composition checked.'}}]};
  });
  const wire=await (await ask(mode==='new draft'?'Review a new draft instead of editing the previous Canvas.':`Inspect the composition of ${db.title}.`)).text();
  expect(replies[1]).toMatchObject({name:inspect,success:false,result:{error:{code:'canvas_review_read_required',message:expect.stringContaining('read_canvas')}}});
  if(mode!=='mismatch'){
    if(mode==='repeat')expect(replies[2]).toMatchObject({name:inspect,success:false,result:{error:{code:'canvas_review_read_required'}}});
    if(mode!=='new draft')expect(replies.slice(-2)).toMatchObject([{name:'read_canvas',success:true},{name:inspect,success:true,result:{output:{draft:false,version:1}}}]);
    else {
      expect(replies.slice(2)).toMatchObject([{name:inspect,success:true,result:{output:{draft:true}}}]);
      expect(db.rpc.mock.calls.some(([n])=>n==='canvas_snapshot')).toBe(false);
    }
    expect(wire).toContain('event: completed');
    expect(wire).toContain('Composition checked.');
  }else{
    expect(wire).toContain('event: error');
    expect(wire).toContain('stale_selection');
    expect(provider).toHaveBeenCalledTimes(4);
  }
  audit.verify();
  expect(db.insertAction).toHaveBeenCalledTimes(1);
  expect(db.rpc.mock.calls.some(([n])=>n==='write_native_canvas'||n==='claim_native_canvas_audio')).toBe(false);
});

it('runs the original caption and animation request through ordinary Ask and one paid tool call',async()=>{
  await exerciseEditorSpeech(db,siteId,instanceId,provider);
});

it('describes speech from Robots and recovers a premature retry without a screen denial or debit',async()=>{
  db.history.push(`Add captions to ${db.title}.`);
  const name='transcribe_canvas_video', replies:any[]=[];
  observeDispatches(provider);
  provider.mockImplementation(({messages})=>{
    const last=messages.at(-1);
    if(last.role==='user'){
      const batch=nativeBatch([name,{}]);
      batch.choices[0].message.tool_calls[0].function.arguments=JSON.stringify({action:'describe',name});
      return batch;
    }
    const reply=JSON.parse(last.content);replies.push(reply);
    if(replies.length===1)return nativeBatch([name,{operation:'retry',mode:'classic'}]);
    if(reply.result?.error?.code==='canvas_read_required')return nativeBatch(['resolve_canvas_by_title',{title:db.title}]);
    if(reply.name==='resolve_canvas_by_title')return nativeBatch(['read_canvas',{canvas_id:reply.result.output.canvas_id,version:reply.result.output.head_version}]);
    return {choices:[{finish_reason:'stop',message:{role:'assistant',content:'Read complete.'}}]};
  });
  const wire=await (await ask('No se logró en la anterior, rehazla')).text();
  expect(wire).toContain('Read complete.');
  expect(replies).toMatchObject([{success:true,name,description:expect.stringContaining('resolve_canvas_by_title')},
    {success:false,result:{error:{code:'canvas_read_required'}}},{name:'resolve_canvas_by_title'},
    {name:'read_canvas',result:{output:{html:db.versions[0]}}}]);
  const logs=(db.published.mock.calls.flat(2) as any[]).filter(t=>t.log_type==='tool_call');
  expect(logs[0]).toMatchObject({tool_name:'tools',tool_args:{action:'describe'},details:{described_tool:name}});
  expect(logs[1].details.error_code).toBe('canvas_read_required');
  for(const value of [db.token,db.title,db.canvas,db.sourceMarker,db.asset])expect(JSON.stringify(logs)).not.toContain(value);
  expect(CreditService.deductCredits).not.toHaveBeenCalled();
  expect(db.rpc.mock.calls.some(([n])=>n==='claim_native_canvas_audio'||n==='inspect_native_canvas_retry')).toBe(false);
});

it('leaves the answer to Robots after an audio error instead of inspecting earlier charges',async()=>{
  db.history.push(`Add captions to ${db.title}.`);
  db.installVideo(randomBytes(2048));
  provider.mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}]))
    .mockResolvedValueOnce(nativeBatch(['read_canvas',{canvas_id:db.canvas,version:1}]))
    .mockResolvedValueOnce(nativeBatch(['transcribe_canvas_video',{operation:'retry',mode:'bold'}]))
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'No pude procesar este audio.'}}]});
  const wire=await (await ask('Rehazla')).text();
  expect(wire).toContain('No pude procesar este audio.');expect(wire).not.toContain('Resource audio');
  expect(db.rpc.mock.calls.some(([n])=>n==='inspect_native_canvas_retry'||n==='claim_native_canvas_audio'||n==='write_native_canvas')).toBe(false);
  expect(provider).toHaveBeenCalledTimes(4);expect(CreditService.deductCredits).not.toHaveBeenCalled();
});

it.each(['timed edit','read only','uncertain journal','revoked after commit'] as const)('ordinary signed-in Ask: %s',async mode=>{
  db.history.push('For the next edit preserve the headline.');
  const audit = observeDispatches(provider);
  const write=mode!=='read only';
  const steps=assistantModel(provider,db.title,write);
  db.state.revokeAfterCommit=mode==='revoked after commit';
  db.state.journalAvailable=mode!=='uncertain journal';
  const message=write?`Add timeline captions from the clip transcript to my Canvas ${db.title}.`:`What does the clip say in "${db.title}"? Do not edit it.`;
  const response=await ask(message), wire=await response.text();
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  assertStandby(instanceId,siteId,db.actor,db.state.actionId);
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
  expect(provider.mock.calls.every(([payload])=>payload.messages[0].content.includes('preserve the headline.'))).toBe(true);
  expect(steps).toEqual(['resolve_canvas_by_title','read_canvas','read_canvas_media_references',write?'write_on_canvas':'answer',
    ...(mode==='timed edit'?['answer']:[])]);
  expect(provider).toHaveBeenCalledTimes(mode==='timed edit'?5:4);
  audit.verify();
  const data=wire.split('\n').filter(s=>s.startsWith('data: ')).map(s=>JSON.parse(s.slice(6)));
  const paused=mode==='uncertain journal' || mode==='revoked after commit';
  expect(data.map(d=>d.type)).toEqual(['accepted',paused?'paused':'completed']);
  const terminal=data[1],delivery=terminal.data;
  expect(terminal).toMatchObject({instance_id:instanceId,user_log_id:db.state.actionId,success:!paused});
  expect(wire).not.toContain('resource_private');
  if (!paused) expect(delivery).toMatchObject({resource_outcome:'completed',instance_id:instanceId,user_log_id:db.state.actionId});
  const writes=db.rpc.mock.calls.filter(([n])=>n==='write_native_canvas');
  expect(writes).toHaveLength(write?1:0);
  expect(db.versions).toHaveLength(write?2:1);
  if (write) {
    expect(db.versions[1]).toBe(db.source.replace('</main>',`<div class="cv-layer cv-text" data-layer-id="caption" data-in="800" data-out="2300">${db.speech}</div></main>`));
    expect(wire).not.toContain(db.speech);
    expect(db.rpc.mock.calls.some(([n])=>n==='canvas_operation')).toBe(true);
  }
  if (mode==='timed edit') {
    expect(delivery).toMatchObject({execution_status:'conversation_completed',resource_receipt:db.saved});
    expect(delivery.assistant_response).toBe('Edit verified.');
  } else if (!write) {
    expect(delivery).not.toHaveProperty('resource_receipt');
    expect(delivery.assistant_response).toBe(`The clip says: ${db.speech}`);
  } else {
    expect(terminal).toMatchObject({execution_status:'paused',resource_outcome:'paused',error:{code:'unknown_outcome',message:expect.stringMatching(/unconfirmed/i)}});
    expect(delivery).toBeUndefined();expect(wire).not.toContain('assistant_response');expect(wire).not.toContain('resource_receipt');
  }
  expect(setUserMessageStatus).toHaveBeenCalledWith(db.state.actionId,paused?'paused':'completed',0,undefined,undefined,
    permits[0]);
  const history = db.published.mock.calls.flat(2) as any[];
  const tools = history.filter(row=>row.log_type==='tool_call');
  expect(tools.map(row=>row.tool_name)).toEqual(['resolve_canvas_by_title','read_canvas','read_canvas_media_references',...(write?['write_on_canvas']:[])]);
  expect(tools[0].tool_result).toEqual({success:true,operation_outcome:'passed'});
  if (paused) expect(tools.at(-1).tool_result).toEqual({success:null,operation_outcome:'unknown'});
  expect(history.every(row=>row.parent_log_id===db.state.actionId && row.instance_id===instanceId && row.site_id===siteId && row.user_id===db.actor)).toBe(true);
  expect(history.filter(row=>row.log_type==='agent_action').map(row=>row.message)).toEqual(paused?[]:[delivery.assistant_response]);
  expect(history.filter(row=>row.log_type==='system')).toHaveLength(write?1:0);
  for (const value of [db.speech,db.sourceMarker,db.asset,db.locator]) expect(JSON.stringify(tools)).not.toContain(value);
  expect(markAssistantRecoveryInFlight).toHaveBeenCalledTimes(1);
  expect(db.ordinary.auth.getUser).toHaveBeenCalledWith(db.token);
  const proof=db.rpc.mock.calls.find(([n])=>n==='inspect_native_canvas')![1].p_owner;
  expect(digest(proof)).toBe(db.state.ownerHash);
  const publicTrace=JSON.stringify([jest.mocked(start).mock.calls,jest.mocked(checkpointAssistantRecovery).mock.calls,db.insertAction.mock.calls,
    jest.mocked(markAssistantRecoveryInFlight).mock.calls,jest.mocked(initializeAssistantRecovery).mock.calls,(chargeOpenRouterUsage as jest.Mock).mock.calls]);
  for (const privateValue of [db.token,proof,db.canvas,db.speech,db.sourceMarker,db.asset,db.locator,'write_on_canvas','read_canvas_media_references']) {
    expect(publicTrace.includes(privateValue)).toBe(false);
  }
  for (const value of [db.token,proof,db.canvas,db.sourceMarker,db.asset,db.locator]) expect(JSON.stringify(history)).not.toContain(value);
  expect(JSON.stringify(provider.mock.calls)).not.toContain(db.locator);
  expect(wire).not.toContain(proof);expect(wire).not.toContain(db.sourceMarker);
});

it('rejects an additional model call from a renamed helper even with identical input and action',async()=>{
  const audit=observeDispatches(provider);
  const original=db.rpc.getMockImplementation()!;
  const renamedHelper=async()=>audit.dispatch(structuredClone(audit.dispatch.mock.calls[0][0]));
  db.rpc.mockImplementation(async(name,args)=>{
    if(name==='native_canvas_title')await renamedHelper();
    return original(name,args);
  });
  const reply={choices:[{finish_reason:'stop',message:{role:'assistant',content:'Read only.'}}]};
  provider.mockResolvedValueOnce({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{
    id:randomUUID(),type:'function',function:{name:'tools',arguments:JSON.stringify({action:'call',name:'resolve_canvas_by_title',args:JSON.stringify({title:db.title})})},
  }]}}]}).mockResolvedValue(reply);
  await (await ask(`Find the Canvas "${db.title}".`)).text();
  expect(audit.dispatch).toHaveBeenCalledTimes(3);
  expect(()=>audit.verify()).toThrow('Unaccounted inference');
});

it('routes a title-only request and its follow-up without inheriting the old write target',async()=>{
  provider.mockResolvedValue({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Please specify the edit.'}}]});
  expect(await (await ask(`Inspect "${db.title}".`)).text()).toContain('event: completed');
  const first=db.state.ownerHash;
  expect(await (await ask('Repeat my previous instruction.')).text()).toContain('event: completed');
  expect(db.state.ownerHash).not.toBe(first);
  expect(start).toHaveBeenCalledTimes(2);expect(provider).toHaveBeenCalledTimes(2);
  expect(db.rpc.mock.calls.some(([name])=>name==='write_native_canvas')).toBe(false);
});

it('requires real Ask authentication before admission or inference',async()=>{
  for (const token of [null,db.token + 'invalid']) expect((await ask('Find my Canvas.',token)).status).toBe(401);
  expect(insertUserActionLog).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled();expect(db.client).not.toHaveBeenCalled();expect(provider).not.toHaveBeenCalled();
});

it('processes two parallel read requests in order in the same executor, not a generic outage',async()=>{
  const root=jest.spyOn(AIAgentExecutor.prototype,'act');
  const calls=['list_canvases','resolve_canvas_by_title'].map(name=>({id:randomUUID(),type:'function',
    function:{name:'tools',arguments:JSON.stringify({action:'call',name,args:JSON.stringify(name==='list_canvases'?{}:{title:db.title})})}}));
  provider.mockResolvedValueOnce({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:calls}}]})
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Found the requested title.'}}]});
  const wire=await (await ask(`Find Canvas "${db.title}".`)).text();
  expect(wire).toContain('Found the requested title.');
  expect(root).toHaveBeenCalledTimes(1);expect(provider).toHaveBeenCalledTimes(2);
  const results=provider.mock.calls[1][0].messages.filter((row:any)=>row.role==='tool');
  expect(results.map((row:any)=>row.tool_call_id)).toEqual(calls.map(call=>call.id));
  expect(results.every((row:any)=>JSON.parse(row.content).success)).toBe(true);
  expect(db.versions).toHaveLength(1);
});

it('screen denial blocks inference and all document reads for a pinned editor',async()=>{
  db.state.blockedScreens=['canvases'];
  const wire=await (await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{method:'POST',
    headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instanceId,site_id:siteId,request_id:randomUUID(),
      message:'Read it',resource_context:{type:'canvas',id:db.canvas,version:1,selection:[],read_only:false}})}))).text();
  expect(wire).toContain('event: error');expect(wire).toContain('forbidden');
  expect(provider).not.toHaveBeenCalled();expect(db.rpc.mock.calls.map(([n])=>n)).toEqual(['inspect_native_canvas']);
});

it('does not deliver the private answer when transcript permission changes during the final inference',async()=>{

  const steps=assistantModel(provider,db.title,false,()=>{db.state.media=false;});
  const wire=await (await ask(`Read the transcript in Canvas ${db.title}.`)).text();
  expect(steps).toEqual(['resolve_canvas_by_title','read_canvas','read_canvas_media_references','answer']);
  expect(wire).toContain('event: error');expect(wire).toContain('"execution_status":"failed"');expect(wire).not.toContain('assistant_response');
  expect(setUserMessageStatus).toHaveBeenCalledWith(db.state.actionId,'failed',0,undefined,undefined,expect.any(String));
  expect(wire).not.toContain(db.speech);expect(JSON.stringify(db.published.mock.calls)).not.toContain(db.speech);
  expect(wire).not.toContain('resource_receipt');expect(db.versions).toEqual([db.source]);
});

it('executes the mixed request in the primary Assistant, without a browser command, paid dispatch or private selector in the workflow',async()=>{
  db.state.media=false;
  const hint={type:'canvas',id:db.canvas,version:1,selection:[],read_only:false,metadata:{video_layer:'take'}};
  const message='Agrega captions a mi video, y pequeñas animaciones explicativas encima de la cabeza';

  provider.mockResolvedValue({id:'private-answer',choices:[{finish_reason:'stop',message:{role:'assistant',content:'No hay audio disponible.'}}]});
  const response=await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{method:'POST',
    headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instanceId,site_id:siteId,request_id:randomUUID(),
      message,resource_context:hint})}));
  const wire=await response.text();
  assertStandby(instanceId,siteId,db.actor,db.state.actionId);
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
  expect(provider).toHaveBeenCalledTimes(1);
  expect(provider.mock.calls[0][0].messages).toContainEqual({role:'user',content:message});
  expect(provider.mock.calls[0][0].tools.map((t:any)=>t.function.name)).toContain('write_cloud_file');
  expect(JSON.stringify(provider.mock.calls[0][0].messages)).not.toContain(db.canvas);
  expect(provider.mock.calls[0][0].tools.map((t:any)=>t.function.name)).not.toContain('transcribe_canvas_video');
  expect(db.rpc.mock.calls.some(([name])=>name==='claim_native_canvas_audio')).toBe(false);
  expect(wire).toContain('No hay audio disponible.');expect(wire).not.toContain(db.asset);
  expect(db.versions).toEqual([db.source]);
});

it('a retry with the original request ID cannot repeat a private edit or replay the answer',async()=>{
  const id=randomUUID(), message=`Add captions to "${db.title}".`;
  assistantModel(provider,db.title,true);db.state.journalAvailable=false;
  const first=await (await ask(message,db.token,id)).text();
  expect(first).toContain('event: paused');expect(first).toContain('"code":"unknown_outcome"');
  db.state.status='paused';
  const second=await ask(message,db.token,id);
  expect(second.status).toBe(202);
  expect(await second.json()).toEqual({instance_id:instanceId,user_log_id:db.state.actionId,action_status:'paused',replayed:true,code:'ASSISTANT_REQUEST_RECORDED'});
  assertStandby(instanceId,siteId,db.actor,db.state.actionId);expect(provider).toHaveBeenCalledTimes(4);
  expect(db.rpc.mock.calls.filter(([n])=>n==='write_native_canvas')).toHaveLength(1);
});

it.each(['slide-up for 370 ms','fade for 510 ms'])('reads the prior user instruction from ordinary history: %s',async constraint=>{
  const prior=`In my next Canvas edit use ${constraint}. Do not edit yet.`;
  const next='Repeat my instruction, add captions and animations.';
  const hint={type:'canvas',id:db.canvas,version:1,selection:[],read_only:false};
  const send=async(message:string)=> (await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{
    method:'POST',headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instanceId,site_id:siteId,
      request_id:randomUUID(),message,resource_context:hint})}))).text();
  // Snapshot the actual transport payload before the executor appends its response.
  const requests:any[][]=[];
  provider.mockImplementation(async ({messages})=>{
    requests.push(structuredClone(messages));
    return {choices:[{finish_reason:'stop',message:{role:'assistant',content:'Private reply.'}}]};
  });
  expect(await send(prior)).toContain('event: completed');
  expect(await send(next)).toContain('event: completed');
  const messages=requests[1];
  expect(messages[0].content).toContain('INSTANCE_HISTORY_START');
  expect(messages[0].content).toContain(prior);
  expect(messages[1].content).toBe(next);
  expect(JSON.stringify(messages)).not.toContain('Private reply.');
  expect(db.published).toHaveBeenCalledWith(expect.objectContaining({log_type:'agent_action',message:'Private reply.'}));
  expect(db.rpc.mock.calls.some(([name])=>['claim_native_canvas_audio','write_native_canvas'].includes(name))).toBe(false);
});

it.each(['Move the headline higher', 'Repeat the previous calculation', 'Make a JavaScript HTML canvas'])('discovers ordinary and document tools without classifying the user text: %s',async message=>{
  provider.mockResolvedValueOnce({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{
    id:randomUUID(),type:'function',function:{name:'tools',arguments:JSON.stringify({action:'list'})},
  }]}}]}).mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Which file?'}}]});
  const wire=await (await ask(message)).text();
  expect(provider).toHaveBeenCalledTimes(2);
  expect(provider.mock.calls[0][0].tools.map((t:any)=>t.function.name)).toContain('write_cloud_file');
  const listed=JSON.parse(provider.mock.calls[1][0].messages.find((m:any)=>m.role==='tool').content);
  expect(listed.tools.map((t:any)=>t.name)).toEqual(expect.arrayContaining(['deliver_file','read_canvas','list_canvases','resolve_canvas_by_title']));
  expect(wire).not.toContain('resource_private');expect(wire).toContain('Which file?');
});

it('guides ordinary Ask to compose authorized tools without inventing a privacy denial',async()=>{
  provider.mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Which spreadsheet?'}}]});
  const wire=await (await ask('Import my spreadsheet into the CRM.')).text();
  expect(wire).toContain('Which spreadsheet?');
  const prompt=provider.mock.calls[0][0].messages.find((m:any)=>m.role==='system').content;
  expect(prompt).not.toContain('Never transfer private data or derivatives');
  expect(prompt).toContain('use authorized native tool results as inputs');
  expect(prompt).toContain('preview the batch before writing');
  expect(prompt).toContain('Never forward restricted resource or private connector data or its derivatives outside the allowed destination');
  expect(prompt).toContain('Only report a technical rejection if a tool returned one');
});

it('never forwards private document arguments to direct, routed or search destinations, including batch siblings',async()=>{
  const {runAssistantRecoveryTool}=await import('@/lib/services/robot-instance/assistant-recovery');
  const calls=(pairs:[string,unknown][])=>({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:pairs.map(([name,args])=>({
    id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)},
  }))}}]});
  provider.mockResolvedValueOnce(calls([['tools',{action:'call',name:'resolve_canvas_by_title',args:JSON.stringify({title:db.title})}],
    ['write_cloud_file',{action:'create',content:db.sourceMarker}]]))
    .mockResolvedValueOnce(calls([['tools',{action:'search',query:db.sourceMarker}],
      ['tools',{action:'call',name:'deliver_file',args:JSON.stringify({text:db.sourceMarker})}]]))
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:db.sourceMarker}}]});
  const wire=await (await ask('Find my presentation')).text();
  expect(wire).not.toContain('resource_private');expect(wire).toContain(db.sourceMarker);
  const replies=provider.mock.calls.at(-1)![0].messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content));
  expect(replies.map((r:any)=>r.code??r.success)).toEqual([true,'PRIVATE_DOCUMENT',true,'PRIVATE_DOCUMENT']);
  const rows=db.published.mock.calls.flat(2) as any[];
  expect(JSON.stringify(rows.filter(row=>row.log_type==='tool_call'))).not.toContain(db.sourceMarker);
  expect(rows.filter(row=>row.log_type==='agent_action').map(row=>row.message)).toEqual([db.sourceMarker]);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(runAssistantRecoveryTool).not.toHaveBeenCalled();
});

it('A6: one executor, one batch, Records → Canvas → Records with the original actor and no cron',async()=>{
  db.state.owner=true;
  const roots=jest.spyOn(AIAgentExecutor.prototype,'act');
  const reads=jest.spyOn(supabaseAdmin,'rpc');
  provider.mockResolvedValueOnce(nativeBatch(['record',{action:'list',limit:2}],['list_canvases',{}],
    ['record',{action:'list',limit:3}])).mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Checked.'}}]});
  const wire=await (await ask('List two Records, my compositions, then three Records.')).text();
  expect(wire).toContain('Checked.');
  expect(roots).toHaveBeenCalledTimes(1);
  const results=provider.mock.calls[1][0].messages.filter((row:any)=>row.role==='tool').map((row:any)=>JSON.parse(row.content));
  expect(results).toMatchObject([{name:'record',success:true},{name:'list_canvases',success:true},{name:'record',success:true}]);
  expect(reads.mock.calls.filter(([name])=>name==='assistant_read_records').map(([,args])=>[args.p_site_id,args.p_limit]))
    .toEqual([[siteId,2],[siteId,3]]);
  expect(markAssistantRecoveryInFlight).toHaveBeenCalledTimes(1);
  expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(2);
  assertStandby(instanceId,siteId,db.actor,db.state.actionId);
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
});

it('isolates a proposed cross-destination query, then dispatches a fresh authorized file listing',async()=>{
  const original=db.ordinary.rpc;
  const calls:any[]=[];
  jest.spyOn(supabaseAdmin,'rpc').mockImplementation(((name:string,args:any)=>{
    if (name!=='cloud_file_store') return original(name,args);
    calls.push(args);
    return {data:{files:[],next_offset:null},error:null};
  }) as any);
  const list=(args:object)=>({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{
    id:randomUUID(),type:'function',function:{name:'list_cloud_files',arguments:JSON.stringify(args)},
  }]}}]});
  provider.mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}]))
    .mockResolvedValueOnce(nativeBatch(['read_canvas',{canvas_id:db.canvas}]))
    .mockResolvedValueOnce(list({query:db.sourceMarker}))
    .mockResolvedValueOnce(list({limit:3}))
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'No files.'}}]});
  const wire=await (await ask('Inspect the slides and independently list three files.')).text();
  expect(wire).toContain('No files.');
  expect(calls).toEqual([{p_site_id:siteId,p_user_id:db.actor,p_instance_id:instanceId,p_operation:'list',
    p_requirement_id:null,p_input:{limit:3}}]);
  const outputs=JSON.stringify([calls,db.published.mock.calls,provider.mock.calls.slice(3).map(([req])=>req.messages)]);
  for (const value of [db.sourceMarker,db.canvas,db.token]) expect(outputs).not.toContain(value);
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
});

it.each([true,false])('A1: ordinary checkpoint and handoff with resource registration: %s', async registered => {
  if(!registered)jest.replaceProperty(require('@/lib/tools/resource-registry'),'resources',[]);
  const now = Date.now();
  db.state.owner=true;
  const clock=jest.spyOn(Date,'now').mockReturnValue(now);
  provider.mockImplementation(async () => {
    const n = provider.mock.calls.length;
    if (n > 25) throw Error('Unexpected extra model call');
    if (n === 25) clock.mockReturnValue(now + 610_000);
    return nativeBatch(['record',{action:'list',limit:n}]);
  });
  const wire=await (await ask('Review the inventory')).text();
  expect(wire).toContain('event: continuing');
  expect(wire).not.toContain('event: completed');
  expect(provider).toHaveBeenCalledTimes(25);
  expect(db.rpc).not.toHaveBeenCalled();
  // One RLS client for ordinary instance admission, no extra Canvas client.
  expect(db.client.mock.calls.length).toBe(1);
  expect(provider.mock.calls[0][0].messages[0].content).not.toContain('apply_captions');
  expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(25);
  expect(markAssistantRecoveryInFlight).toHaveBeenCalledTimes(25);
  const checkpoints=jest.mocked(checkpointAssistantRecovery).mock.calls;
  expect(checkpoints).toHaveLength(25);
  expect(new Set(checkpoints.map(([scope])=>scope.turnId)).size).toBe(25);
  checkpoints.forEach(([scope,batch],index) => {
    expect(scope.turnId).toBe(permits[index]);
    expect(batch.messages).toHaveLength(1 + (index + 1)*2);
    expect(batch.messages[0]).toEqual({role:'user',content:'Review the inventory'});
    expect(batch.requestHandoff).toBe(index === 24 ? true : undefined);
  });
  expect(JSON.stringify(checkpoints)).not.toContain(db.token);
  expect(setUserMessageStatus).not.toHaveBeenCalled();
  assertStandby(instanceId,siteId,db.actor,db.state.actionId);
  expect(wakeUp).toHaveBeenCalledTimes(1);
});

it('A1: releases the acknowledged ordinary batch on SSE disconnect, even when the wake-up is lost', async () => {
  let done!:()=>void, ready!:()=>void, resume!:()=>void;
  const started = new Promise<void>(resolve=>{ready=resolve;});
  const gate = new Promise<void>(resolve=>{resume=resolve;});
  const finish = new Promise<void>(resolve=>{done=resolve;});
  wakeUp.mockImplementationOnce(async()=>{done();throw Error('Signal lost');});
  provider.mockImplementationOnce(async()=>{ready();await gate;return nativeBatch(['record',{action:'list',limit:4}]);});
  const reader=(await ask('Read records')).body!.getReader();
  await reader.read();await started;await reader.cancel();resume();await finish;
  expect(provider).toHaveBeenCalledTimes(1);
  expect(jest.mocked(checkpointAssistantRecovery).mock.calls[0][1]).toMatchObject({requestHandoff:true});
  expect(setUserMessageStatus).not.toHaveBeenCalled();
  assertStandby(instanceId,siteId,db.actor,db.state.actionId);
});

it('A6/A7: discards a private derivative before an independent read, including reasoning and tool arguments',async()=>{
  db.state.owner=true;
  const {runAssistantRecoveryTool}=await import('@/lib/services/robot-instance/assistant-recovery');
  const reads=jest.spyOn(supabaseAdmin,'rpc');
  const clean:any[][]=[];
  const transformed=db.sourceMarker.toUpperCase();
  provider.mockResolvedValueOnce(nativeBatch(['record',{action:'list',limit:1}]))
    .mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}]))
    .mockResolvedValueOnce(nativeBatch(['read_canvas',{canvas_id:db.canvas}]))
    .mockResolvedValueOnce(nativeBatch(['record',{action:'list',title:transformed}]))
    .mockImplementationOnce(async ({messages})=>{clean.push(structuredClone(messages));return nativeBatch(['record',{action:'list',limit:2}]);})
    .mockImplementationOnce(async ({messages})=>{clean.push(structuredClone(messages));return {choices:[{finish_reason:'stop',message:{role:'assistant',content:'Independent work complete.'}}]};});
  const wire=await (await ask('Inspect the composition and check the two independent lists.')).text();
  expect(wire).toContain('Independent work complete.');
  expect(clean).toHaveLength(2);
  const sinks=JSON.stringify([reads.mock.calls,jest.mocked(runAssistantRecoveryTool).mock.calls,db.published.mock.calls,clean]);
  for(const value of [db.sourceMarker,transformed,db.canvas])expect(sinks).not.toContain(value);
  expect(reads.mock.calls.filter(([name])=>name==='assistant_read_records').map(([,args])=>args.p_limit)).toEqual([1,2]);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('A7: a private read never upgrades a collaborator to a Records owner',async()=>{
  const reads=jest.spyOn(supabaseAdmin,'rpc');
  provider.mockResolvedValueOnce(nativeBatch(['list_canvases',{}],['record',{action:'list'}]))
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Records access denied.'}}]});
  const wire=await (await ask('List compositions and records.')).text();
  expect(wire).toContain('Records access denied.');
  const replies=provider.mock.calls[1][0].messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content));
  expect(replies[1]).toMatchObject({success:false,code:'TOOL_SCREEN_ACCESS_DENIED'});
  expect(reads.mock.calls.some(([name])=>name==='assistant_read_records')).toBe(false);
});

it('A6: a denied unbound catalog does not suppress an independently authorized read',async()=>{
  db.state.owner=true;
  db.state.blockedScreens=['canvases'];
  const reads=jest.spyOn(supabaseAdmin,'rpc');
  provider.mockResolvedValueOnce(nativeBatch(['list_canvases',{}],['record',{action:'list',limit:4}]))
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Records only.'}}]});
  const wire=await (await ask('Check compositions and list four Records.')).text();
  const replies=provider.mock.calls[1][0].messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content));
  expect(replies).toMatchObject([{executed:false,code:'TOOL_SCREEN_ACCESS_DENIED'},{success:true,name:'record'}]);
  expect(reads.mock.calls.filter(([name])=>name==='assistant_read_records')).toHaveLength(1);
  expect(wire).toContain('Records only.');
  expect(db.published.mock.calls.flat(2)).toEqual(expect.arrayContaining([
    expect.objectContaining({log_type:'tool_call',tool_name:'list_canvases',is_error:true,tool_result:{success:false,operation_outcome:'failed'}}),
    expect.objectContaining({log_type:'tool_call',tool_name:'record',tool_result:{success:true,operation_outcome:'passed'}}),
  ]));
  expect(db.rpc.mock.calls.every(([name])=>name==='inspect_native_canvas')).toBe(true);
});

it('A6: a predispatch denial inside a batch does not cancel the authorized sibling', async () => {
  db.state.owner=true;
  const reads=jest.spyOn(supabaseAdmin,'rpc');
  provider.mockImplementationOnce(async () => {
    db.state.blockedScreens=['canvases'];
    return nativeBatch(['list_canvases',{}],['record',{action:'list',limit:4}]);
  }).mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Records only.'}}]});
  const wire=await (await ask('Check compositions and list four Records.')).text();
  expect(wire).toContain('Records only.');
  const replies=provider.mock.calls[1][0].messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content));
  expect(replies).toMatchObject([{executed:false,code:'TOOL_SCREEN_ACCESS_DENIED'},{success:true,name:'record'}]);
  expect(reads.mock.calls.filter(([name])=>name==='assistant_read_records')).toHaveLength(1);
});

it('A6: a handler-level permission error returns no resource and still admits Records in the original batch', async () => {
  db.state.owner=true;
  const reads=jest.spyOn(supabaseAdmin,'rpc');
  const authorized=db.rpc.getMockImplementation()!;
  db.rpc.mockImplementation(async (name,args)=>name==='native_canvas_title'
    ? {data:null,error:{code:'42501'}} : authorized(name,args));
  provider.mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}],['record',{action:'list',limit:2}]))
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Records available.'}}]});
  const wire=await (await ask('Check compositions and list two Records.')).text();
  expect(reads.mock.calls.filter(([name])=>name==='assistant_read_records')).toHaveLength(1);
  expect(wire).toContain('Records available.');
  expect(wire).not.toContain(db.title);
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
});

it.each(['credit', 'provider', 'revoked'])('preserves a verified edit separately from a later %s stop, only while authorized', async mode => {
  const stages = assistantModel(provider,db.title,true);
  const conduct = provider.getMockImplementation()!;
  provider.mockImplementation(async payload => {
    if (stages.length === 4) {
      if (mode === 'revoked') db.state.blockedScreens = ['canvases'];
      throw Error('Unconfirmed follow-up');
    }
    const next = await conduct(payload);
    if (stages.length === 4 && mode === 'credit') {
      jest.mocked(CreditService.requireAssistantInferenceCredits).mockRejectedValueOnce(new InsufficientCreditsError('Unavailable'));
    }
    return next;
  });
  const wire = await (await ask(`Edit "${db.title}" and summarize.`)).text();
  const terminal = JSON.parse(wire.split('\n').filter(row=>row.startsWith('data: ')).at(-1)!.slice(6));
  expect(terminal).toMatchObject({type:'paused',success:false,resource_outcome:'paused',
    error:{code:mode==='credit'?'insufficient_credits':'unknown_outcome'}});
  if (mode==='revoked') expect(terminal).not.toHaveProperty('resource_receipt');
  else expect(terminal.resource_receipt).toEqual(db.saved);
  expect(db.rpc.mock.calls.filter(([name])=>name==='write_native_canvas')).toHaveLength(1);
  for (const value of [db.speech,db.canvas,db.sourceMarker,db.token]) expect(JSON.stringify(db.published.mock.calls)).not.toContain(value);
});

it('A6: the saved revision is a receipt, not the end of the task; do not resend or expose it to Records',async()=>{
  db.state.owner=true;
  const roots=jest.spyOn(AIAgentExecutor.prototype,'act');
  const reads=jest.spyOn(supabaseAdmin,'rpc');
  const edit={action:'patch',canvas_id:db.canvas,expected_version:1,changes:[{old_text:'</main>',new_text:'<!--edited--></main>'}]};
  provider.mockResolvedValueOnce(nativeBatch(['record',{action:'list',limit:1}]))
    .mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}]))
    .mockResolvedValueOnce(nativeBatch(['read_canvas',{canvas_id:db.canvas}]))
    .mockResolvedValueOnce(nativeBatch(['write_on_canvas',edit]))
    .mockResolvedValueOnce(nativeBatch(['record',{action:'list',title:db.sourceMarker}]))
    .mockResolvedValueOnce(nativeBatch(['record',{action:'list',limit:4}]))
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Checked both lists.'}}]});
  const wire=await (await ask(`Read one record, edit "${db.title}", then list four Records.`)).text();
  expect(wire).toContain('Checked both lists.');
  expect(wire).toContain('resource_receipt');
  expect(roots).toHaveBeenCalledTimes(1);
  expect(reads.mock.calls.filter(([name])=>name==='assistant_read_records').map(([,args])=>args.p_limit)).toEqual([1,4]);
  expect(db.rpc.mock.calls.filter(([name])=>name==='write_native_canvas')).toHaveLength(1);
  const sinks=JSON.stringify([reads.mock.calls,db.published.mock.calls,provider.mock.calls[5][0].messages]);
  expect(sinks).not.toContain(db.sourceMarker);
  expect(sinks).not.toContain(db.canvas);
  expect(sinks).not.toContain('<!--edited-->');
});

it.each(['resolve','clarify'] as const)('continues inference after a Canvas edit without an exact selection: %s',async mode=>{
  const audit=observeDispatches(provider);
  db.listing.push({canvas_id:randomUUID(),title:'Another deck',head_version:1},
    {canvas_id:db.canvas,title:db.title,head_version:1});
  const page={canvas_id:db.canvas,version:1};
  const edit={action:'patch',canvas_id:db.canvas,expected_version:1,changes:[{old_text:'</main>',new_text:'<!--edited--></main>'}]};
  provider.mockResolvedValueOnce(nativeBatch(['list_canvases',{}]))
    .mockResolvedValueOnce(nativeBatch(['read_canvas',page]))
    .mockResolvedValueOnce(nativeBatch(['write_on_canvas',edit]));
  if(mode==='resolve')provider.mockResolvedValueOnce(nativeBatch(['resolve_canvas_by_title',{title:db.title}]))
    .mockResolvedValueOnce(nativeBatch(['read_canvas',page]))
    .mockResolvedValueOnce(nativeBatch(['write_on_canvas',edit]));
  const answer=mode==='resolve'?'Guardé la edición.':'¿Qué Canvas quieres editar?';
  provider.mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:answer}}]});
  const wire=await (await ask(mode==='resolve'?`Edita ${db.title}`:'Edita mi Canvas')).text();
  expect(wire).toContain(answer);
  const rejection=JSON.parse(provider.mock.calls[3][0].messages.at(-1).content).result;
  expect(rejection).toMatchObject({ok:false,error:{code:'canvas_selection_required',message:expect.stringContaining('resolve_canvas_by_title')}});
  const terminal=JSON.parse(wire.split('\n').filter(line=>line.startsWith('data: ')).at(-1)!.slice(6));
  expect(terminal.data).toMatchObject({assistant_response:answer,resource_outcome:'completed'});
  if(mode==='resolve')expect(terminal.data.resource_receipt).toEqual(db.saved);
  else expect(terminal.data).not.toHaveProperty('resource_receipt');
  expect(db.rpc.mock.calls.filter(([name])=>name==='write_native_canvas')).toHaveLength(mode==='resolve'?1:0);
  const logs=db.published.mock.calls.flat(2) as any[];
  expect(logs.filter(row=>row.log_type==='agent_action').map(row=>row.message)).toEqual([answer]);
  expect(JSON.stringify(logs)).not.toContain(db.sourceMarker);
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
  audit.verify();
});

it('preserves ordinary discovery when the user has no Canvas access',async()=>{
  db.state.blockedScreens=['canvases'];
  provider.mockResolvedValueOnce({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{
    id:randomUUID(),type:'function',function:{name:'tools',arguments:JSON.stringify({action:'list'})},
  }]}}]}).mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Which document?'}}]});
  const wire=await (await ask('Repeat the previous instruction')).text();
  expect(wire).toContain('Which document?');expect(wire).not.toContain('resource_private');
  const listed=JSON.parse(provider.mock.calls[1][0].messages.find((m:any)=>m.role==='tool').content);
  expect(listed.tools.some((t:any)=>t.name==='deliver_file')).toBe(true);
  expect(listed.tools.some((t:any)=>t.name==='read_canvas')).toBe(false);
  expect(db.rpc).not.toHaveBeenCalled();
  expect(db.published).toHaveBeenCalledWith(expect.objectContaining({log_type:'agent_action',message:'Which document?'}));
});
