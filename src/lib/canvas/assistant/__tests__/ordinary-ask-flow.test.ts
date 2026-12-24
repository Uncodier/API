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
import { AIAgentExecutor } from '@/lib/custom-automation/ai-agent-executor';
import { ModelTransport } from '@/lib/custom-automation/executor/model-transport';

// Real admission, stream, executor, host router, argument checking and operation handlers.
// No live database, provider, status telemetry or billing.
jest.mock('@/lib/agentbase/agents/targetEvaluator/validateResults.js',()=>({}));
jest.mock('puppeteer',()=>({}));
jest.mock('puppeteer-core',()=>({}));
jest.mock('@vercel/sandbox',()=>({}));
jest.mock('workflow/api',()=>({start:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/workflow',()=>({runAssistantWorkflow:jest.fn()}));
jest.mock('@supabase/supabase-js',()=>({createClient:jest.fn()}));
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{}}));
jest.mock('@/lib/services/api-keys/ApiKeyService',()=>({ApiKeyService:{validateApiKey:async()=>({isValid:false})}}));
jest.mock('@/lib/services/embeddings-service',()=>({EmbeddingsService:{}}));
jest.mock('@/lib/services/ai/openrouter',()=>({...jest.requireActual('@/lib/services/ai/openrouter'),createOpenRouterClient:jest.fn()}));
jest.mock('@/lib/services/billing/openrouter-usage-billing',()=>({chargeOpenRouterUsage:jest.fn()}));
jest.mock('@/lib/services/billing/CreditService',()=>({CreditService:{requireAssistantInferenceCredits:jest.fn()}}));
jest.mock('@/lib/services/robot-instance/assistant-executor-legacy',()=>({}));
jest.mock('@/lib/services/robot-instance/instance-context-inference',()=>({}));
jest.mock('@/lib/services/robot-instance/InstanceAssetsService',()=>({InstanceAssetsService:{getAssetsContext:async()=>({text:'',images:[]})}}));
jest.mock('@/lib/services/workflow-robot/procurement-access',()=>({canReadProcurementWorkflowInstanceAsActor:async()=>true}));
jest.mock('@/app/api/robots/instance/assistant/utils',()=>({getInstanceAssistantTools:(...args:any[])=>jest.requireActual('@/app/api/robots/instance/assistant/assistant-tools').getInstanceAssistantTools(...args),loadAssistantAgentContext:async()=>({background:'You are Robots.'}),
  determineInstanceCapabilities:()=>({capabilities:{},shouldUseSDKTools:false})}));
jest.mock('@/app/api/robots/instance/assistant/requirement-context',()=>({loadAssistantRequirementContext:async()=>({activeRequirementId:null})}));
jest.mock('@/app/api/agents/tools/publish/social-media',()=>({validateSocialMediaAttachment:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/cloud-context',()=>({resolveAssistantFileEnvironment:async()=>({})}));
jest.mock('@/lib/status/telemetry',()=>({recordTelemetry:jest.fn()}));
jest.mock('@/lib/services/robot-instance/assistant-recovery',()=>({runAssistantRecoveryTool:jest.fn(async(_s:any,_n:any,_a:any,execute:()=>Promise<any>)=>execute()),
  assertAssistantRecoveryActive:jest.fn(), initializeAssistantRecovery:jest.fn(), checkpointAssistantRecovery:jest.fn(),
  markAssistantRecoveryInFlight:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/skill-selection',()=>({requiredSkillsPrompt:()=>'',assistantSkillSelectionSchema:{shape:{}},approvedCommunityImport:()=>null,resolveAssistantSkillSelection:async()=>({skill_mode:'auto',skills:[]})}));
jest.mock('@/app/api/robots/instance/assistant/user-message-log',()=>({insertUserActionLog:jest.fn(),setUserMessageStatus:jest.fn(async()=>true)}));

const env = process.env, siteId=randomUUID(), instanceId=randomUUID();
let db: ReturnType<typeof askStorage>;
const provider = jest.fn();
const wakeUp = jest.fn();
const permits: string[] = [];
const standby = () => {
  expect(start).toHaveBeenCalledTimes(1);
  const args = jest.mocked(start).mock.calls[0][1];
  expect(args).toEqual([instanceId, '', siteId, db.actor, [], false, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, {userMessageLogId:db.state.actionId,requestDeadline:expect.any(Number)}]);
};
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

});
afterEach(()=>{process.env=env;jest.restoreAllMocks();});

async function ask(message: string, token:string|null=db.token, requestId=randomUUID()) {
  return POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{method:'POST',
    headers:token?{Authorization:`Bearer ${token}`}:{},
    body:JSON.stringify({instance_id:instanceId,site_id:siteId,request_id:requestId,message})}));
}

function assistantModel(write: boolean, beforeAnswer?: () => void) {
  const steps:string[]=[];
  provider.mockImplementation(async ({messages,tools})=>{
    const offered=tools.map((t:any)=>t.function.name);
    const previous=messages.at(-1), output=previous.role==='tool'?JSON.parse(previous.content).result?.output:undefined;
    const call=(name:string,args:unknown)=>{
      if (!offered.includes('tools')) throw Error(`Missing private operation: ${name}`);
      steps.push(name);
      return {id:`case${steps.length}`,choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:`call${steps.length}`,type:'function',function:{name:'tools',arguments:JSON.stringify({action:'call',name,args:JSON.stringify(args)})}}]}}]};
    };
    switch (steps.length) {
      case 0: return call('resolve_canvas_by_title',{title:db.title});
      case 1: return call('read_canvas',{canvas_id:output.canvas_id,version:output.head_version});
      case 2: return call('read_canvas_media_references',{canvas_id:output.canvas_id,version:output.version,layer_id:output.html.match(/data-layer-id="([^"]+)"/)[1]});
      case 3: {
        const line=output.items[0];
        if (!write) {beforeAnswer?.();steps.push('answer');return {id:'read-answer',choices:[{finish_reason:'stop',message:{role:'assistant',content:`The clip says: ${line.text}`}}]};}
        const page=JSON.parse(messages.filter((m:any)=>m.role==='tool')[1].content).result.output;
        const caption=`<div class="cv-layer cv-text" data-layer-id="caption" data-in="${line.timeline_from_ms}" data-out="${line.timeline_to_ms}">${line.text}</div>`;
        return call('write_on_canvas',{action:'patch',canvas_id:page.canvas_id,expected_version:page.version,changes:[{old_text:'</main>',new_text:caption+'</main>'}]});
      }
      case 4: steps.push('answer');return {id:'write-answer',choices:[{finish_reason:'stop',message:{role:'assistant',content:'Edit verified.'}}]};
      default: throw Error('Unexpected private model replay');
    }
  });
  return steps;
}

it.each(['timed edit','read only','uncertain journal','revoked after commit'] as const)('ordinary signed-in Ask: %s',async mode=>{
  db.history.push('For the next edit preserve the headline.');
  const audit = observeDispatches();
  const write=mode!=='read only';
  const steps=assistantModel(write);
  db.state.revokeAfterCommit=mode==='revoked after commit';
  db.state.journalAvailable=mode!=='uncertain journal';
  const message=write?`Add timeline captions from the clip transcript to my Canvas "${db.title}".`:`What does the clip say in "${db.title}"? Do not edit it.`;
  const response=await ask(message), wire=await response.text();
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  standby();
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
  if (!paused) expect(delivery).toMatchObject({canvas_private:true,canvas_outcome:'completed',instance_id:instanceId,user_log_id:db.state.actionId});
  const writes=db.rpc.mock.calls.filter(([n])=>n==='write_native_canvas');
  expect(writes).toHaveLength(write?1:0);
  expect(db.versions).toHaveLength(write?2:1);
  if (write) {
    expect(db.versions[1]).toBe(db.source.replace('</main>',`<div class="cv-layer cv-text" data-layer-id="caption" data-in="800" data-out="2300">${db.speech}</div></main>`));
    expect(wire).not.toContain(db.speech);
    expect(db.rpc.mock.calls.some(([n])=>n==='canvas_operation')).toBe(true);
  }
  if (mode==='timed edit') {
    expect(delivery).toMatchObject({execution_status:'conversation_completed',canvas_receipt:db.saved});
    expect(delivery.assistant_response).toBe('Edit verified.');
    expect(JSON.stringify(db.published.mock.calls)).not.toContain('Edit verified.');
  } else if (!write) {
    expect(delivery).not.toHaveProperty('canvas_receipt');
    expect(delivery.assistant_response).toBe(`The clip says: ${db.speech}`);
  } else {
    expect(terminal).toMatchObject({execution_status:'paused',canvas_outcome:'paused',error:{code:'unknown_outcome',message:expect.stringMatching(/unconfirmed/i)}});
    expect(delivery).toBeUndefined();expect(wire).not.toContain('assistant_response');expect(wire).not.toContain('canvas_receipt');
  }
  expect(setUserMessageStatus).toHaveBeenCalledWith(db.state.actionId,paused?'paused':'completed',0,undefined,undefined,
    permits[0]);
  expect(db.published).toHaveBeenCalledTimes(1);
  expect(markAssistantRecoveryInFlight).toHaveBeenCalledTimes(1);
  expect(db.ordinary.auth.getUser).toHaveBeenCalledWith(db.token);
  const proof=db.rpc.mock.calls.find(([n])=>n==='inspect_native_canvas')![1].p_owner;
  expect(digest(proof)).toBe(db.state.ownerHash);
  const publicTrace=JSON.stringify([jest.mocked(start).mock.calls,jest.mocked(checkpointAssistantRecovery).mock.calls,db.insertAction.mock.calls,db.published.mock.calls,
    jest.mocked(markAssistantRecoveryInFlight).mock.calls,jest.mocked(initializeAssistantRecovery).mock.calls,(chargeOpenRouterUsage as jest.Mock).mock.calls]);
  for (const privateValue of [db.token,proof,db.canvas,db.speech,db.sourceMarker,db.asset,db.locator,'write_on_canvas','read_canvas_media_references']) {
    expect(publicTrace.includes(privateValue)).toBe(false);
  }
  expect(JSON.stringify(provider.mock.calls)).not.toContain(db.locator);
  expect(wire).not.toContain(proof);expect(wire).not.toContain(db.sourceMarker);
});

// Observe both the real executor and its outbound transport, independently of
// labels and IDs reported by the tool. Snapshots must precede transcript mutation.
function observeDispatches() {
  const roots = jest.spyOn(AIAgentExecutor.prototype,'act');
  const transport = jest.spyOn(ModelTransport.prototype as any,'requestTurn');
  const snapshots:any[][]=[];
  const dispatch = jest.fn(async(payload:any) => {
    snapshots.push(structuredClone(payload.messages));
    return provider(payload);
  });
  jest.mocked(createOpenRouterClient).mockReturnValue({chat:{completions:{create:dispatch}}} as any);
  function verify() {
    if (roots.mock.calls.length!==1 || snapshots.length!==transport.mock.calls.length ||
      transport.mock.contexts.some(owner=>owner!==roots.mock.contexts[0])) throw Error('Unaccounted inference');
    expect(snapshots.length).toBeGreaterThan(0);
    for (let i=1;i<snapshots.length;i++) {
      const previous=snapshots[i-1], current=snapshots[i];
      expect(current.slice(0,previous.length)).toEqual(previous);
      const additions=current.slice(previous.length);
      expect(additions.map(m=>m.role)).toEqual(['assistant','tool']);
      expect(additions[0].tool_calls[0].id).toBe(additions[1].tool_call_id);
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(snapshots.length);
  }
  return {verify,dispatch};
}

it('rejects an additional model call from a renamed helper even with identical input and action',async()=>{
  const audit=observeDispatches();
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
  const wire=await (await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant/canvas',{method:'POST',
    headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instanceId,site_id:siteId,request_id:randomUUID(),
      message:'Read it',canvas_hint:{canvas_id:db.canvas,version:1,selection:[],read_only:false}})}))).text();
  expect(wire).toContain('event: error');expect(wire).toContain('forbidden');
  expect(provider).not.toHaveBeenCalled();expect(db.rpc.mock.calls.map(([n])=>n)).toEqual(['inspect_native_canvas']);
});

it('does not deliver the private answer when transcript permission changes during the final inference',async()=>{

  const steps=assistantModel(false,()=>{db.state.media=false;});
  const wire=await (await ask(`Read the transcript in Canvas ${db.title}.`)).text();
  expect(steps).toEqual(['resolve_canvas_by_title','read_canvas','read_canvas_media_references','answer']);
  expect(wire).toContain('event: error');expect(wire).toContain('"execution_status":"failed"');expect(wire).not.toContain('assistant_response');
  expect(setUserMessageStatus).toHaveBeenCalledWith(db.state.actionId,'failed',0,undefined,undefined,expect.any(String));
  expect(wire).not.toContain(db.speech);expect(JSON.stringify(db.published.mock.calls)).not.toContain(db.speech);
  expect(wire).not.toContain('canvas_receipt');expect(db.versions).toEqual([db.source]);
});

it('executes the mixed request in the primary Assistant, without a browser command, paid dispatch or private selector in the workflow',async()=>{
  db.state.media=false;
  const hint={canvas_id:db.canvas,version:1,selection:[],read_only:false,video_layer:'take'};
  const message='Agrega captions a mi video, y pequeñas animaciones explicativas encima de la cabeza';

  provider.mockResolvedValue({id:'private-answer',choices:[{finish_reason:'stop',message:{role:'assistant',content:'No hay audio disponible.'}}]});
  const response=await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant/canvas',{method:'POST',
    headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instanceId,site_id:siteId,request_id:randomUUID(),
      message,canvas_hint:hint})}));
  const wire=await response.text();
  standby();
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
  expect(provider).toHaveBeenCalledTimes(1);
  expect(provider.mock.calls[0][0].messages).toContainEqual({role:'user',content:message});
  expect(provider.mock.calls[0][0].tools.map((t:any)=>t.function.name)).toContain('write_cloud_file');
  expect(JSON.stringify(provider.mock.calls[0][0].messages)).not.toContain(db.canvas);
  expect(provider.mock.calls[0][0].tools.map((t:any)=>t.function.name)).not.toContain('transcribe_canvas_video');
  expect(db.rpc.mock.calls.some(([name])=>name==='begin_native_canvas_speech')).toBe(false);
  expect(wire).toContain('No hay audio disponible.');expect(wire).not.toContain(db.asset);
  expect(db.versions).toEqual([db.source]);
});

it('a retry with the original request ID cannot repeat a private edit or replay the answer',async()=>{
  const id=randomUUID(), message=`Add captions to "${db.title}".`;
  assistantModel(true);db.state.journalAvailable=false;
  const first=await (await ask(message,db.token,id)).text();
  expect(first).toContain('event: paused');expect(first).toContain('"code":"unknown_outcome"');
  db.state.status='paused';
  const second=await ask(message,db.token,id);
  expect(second.status).toBe(202);
  expect(await second.json()).toEqual({instance_id:instanceId,user_log_id:db.state.actionId,action_status:'paused',replayed:true,code:'ASSISTANT_REQUEST_RECORDED'});
  standby();expect(provider).toHaveBeenCalledTimes(4);
  expect(db.rpc.mock.calls.filter(([n])=>n==='write_native_canvas')).toHaveLength(1);
});

it.each(['slide-up for 370 ms','fade for 510 ms'])('reads the prior user instruction from ordinary history: %s',async constraint=>{
  const prior=`In my next Canvas edit use ${constraint}. Do not edit yet.`;
  const next='Repeat my instruction, add captions and animations.';
  const hint={canvas_id:db.canvas,version:1,selection:[],read_only:false};
  const send=async(message:string)=> (await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant/canvas',{
    method:'POST',headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instanceId,site_id:siteId,
      request_id:randomUUID(),message,canvas_hint:hint})}))).text();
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
  expect(JSON.stringify(db.published.mock.calls)).not.toContain('Private reply.');
  expect(db.rpc.mock.calls.some(([name])=>['begin_native_canvas_speech','write_native_canvas'].includes(name))).toBe(false);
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
  expect(wire).not.toContain('canvas_private');expect(wire).toContain('Which file?');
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
  expect(wire).toContain('canvas_private');expect(wire).toContain(db.sourceMarker);
  const replies=provider.mock.calls.at(-1)![0].messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content));
  expect(replies.map((r:any)=>r.code??r.success)).toEqual([true,'PRIVATE_DOCUMENT',true,'PRIVATE_DOCUMENT']);
  expect(JSON.stringify(db.published.mock.calls)).not.toContain(db.sourceMarker);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(runAssistantRecoveryTool).not.toHaveBeenCalled();
});

function nativeBatch(...calls:[string,object][]) {
  return {choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:calls.map(([name,args])=>({
    id:randomUUID(),type:'function',function:{name:'tools',arguments:JSON.stringify({action:'call',name,args:JSON.stringify(args)})},
  }))}}]};
}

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
  standby();
  expect(checkpointAssistantRecovery).not.toHaveBeenCalled();
});

it('A1: checks in ordinary batches under successive permits and hands off at a physical cutoff without another dispatch', async () => {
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
  standby();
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
  standby();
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
  const stages = assistantModel(true);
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
  expect(terminal).toMatchObject({type:'paused',success:false,canvas_outcome:'paused',
    error:{code:mode==='credit'?'insufficient_credits':'unknown_outcome'}});
  if (mode==='revoked') expect(terminal).not.toHaveProperty('canvas_receipt');
  else expect(terminal.canvas_receipt).toEqual(db.saved);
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
    .mockResolvedValueOnce(nativeBatch(['write_on_canvas',edit],['record',{action:'list',title:db.sourceMarker}]))
    .mockResolvedValueOnce(nativeBatch(['record',{action:'list',limit:4}]))
    .mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Checked both lists.'}}]});
  const wire=await (await ask(`Read one record, edit "${db.title}", then list four Records.`)).text();
  expect(wire).toContain('Checked both lists.');
  expect(wire).toContain('canvas_receipt');
  expect(roots).toHaveBeenCalledTimes(1);
  expect(reads.mock.calls.filter(([name])=>name==='assistant_read_records').map(([,args])=>args.p_limit)).toEqual([1,4]);
  expect(db.rpc.mock.calls.filter(([name])=>name==='write_native_canvas')).toHaveLength(1);
  const sinks=JSON.stringify([reads.mock.calls,db.published.mock.calls,provider.mock.calls[5][0].messages]);
  expect(sinks).not.toContain(db.sourceMarker);
  expect(sinks).not.toContain(db.canvas);
  expect(sinks).not.toContain('<!--edited-->');
});

it('preserves ordinary discovery when the user has no Canvas access',async()=>{
  db.state.blockedScreens=['canvases'];
  provider.mockResolvedValueOnce({choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{
    id:randomUUID(),type:'function',function:{name:'tools',arguments:JSON.stringify({action:'list'})},
  }]}}]}).mockResolvedValueOnce({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Which document?'}}]});
  const wire=await (await ask('Repeat the previous instruction')).text();
  expect(wire).toContain('Which document?');expect(wire).not.toContain('canvas_private');
  const listed=JSON.parse(provider.mock.calls[1][0].messages.find((m:any)=>m.role==='tool').content);
  expect(listed.tools.some((t:any)=>t.name==='deliver_file')).toBe(true);
  expect(listed.tools.some((t:any)=>t.name==='read_canvas')).toBe(false);
  expect(db.rpc).not.toHaveBeenCalled();
  expect(db.published).toHaveBeenCalledWith(expect.objectContaining({log_type:'agent_action',message:'Which document?'}));
});
