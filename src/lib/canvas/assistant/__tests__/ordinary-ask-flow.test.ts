import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { start } from 'workflow/api';
import { createClient } from '@supabase/supabase-js';
import { POST } from '@/app/api/robots/instance/assistant/route';
import { initializeAssistantRecovery, markAssistantRecoveryInFlight } from '@/lib/services/robot-instance/assistant-recovery';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { insertUserActionLog, setUserMessageStatus } from '@/app/api/robots/instance/assistant/user-message-log';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';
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
jest.mock('@/lib/services/robot-instance/assistant-recovery',()=>({runAssistantRecoveryTool:jest.fn(async(_s:any,_n:any,_a:any,execute:()=>Promise<any>)=>execute()),assertAssistantRecoveryActive:jest.fn(),initializeAssistantRecovery:jest.fn(),markAssistantRecoveryInFlight:jest.fn(async()=> 'saved')}));
jest.mock('@/app/api/robots/instance/assistant/skill-selection',()=>({requiredSkillsPrompt:()=>'',assistantSkillSelectionSchema:{shape:{}},approvedCommunityImport:()=>null,resolveAssistantSkillSelection:async()=>({skill_mode:'auto',skills:[]})}));
jest.mock('@/app/api/robots/instance/assistant/user-message-log',()=>({insertUserActionLog:jest.fn(),setUserMessageStatus:jest.fn(async()=>true)}));

const env = process.env, siteId=randomUUID(), instanceId=randomUUID();
let db: ReturnType<typeof askStorage>;
const provider = jest.fn();
beforeEach(()=>{
  process.env = {...env,NEXT_PUBLIC_SUPABASE_URL:'https://db.example.invalid',NEXT_PUBLIC_SUPABASE_ANON_KEY:`sb_publishable_${randomBytes(24).toString('base64url')}`};
  jest.clearAllMocks(); provider.mockReset();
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
  expect(start).not.toHaveBeenCalled();
  expect(provider.mock.calls.every(([payload])=>payload.messages[0].content.includes('preserve the headline.'))).toBe(true);
  expect(steps).toEqual(['resolve_canvas_by_title','read_canvas','read_canvas_media_references',write?'write_on_canvas':'answer']);
  expect(provider).toHaveBeenCalledTimes(4);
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
    expect(delivery).not.toHaveProperty('assistant_response');
  } else if (!write) {
    expect(delivery).not.toHaveProperty('canvas_receipt');
    expect(delivery.assistant_response).toBe(`The clip says: ${db.speech}`);
  } else {
    expect(terminal).toMatchObject({execution_status:'paused',canvas_outcome:'paused',error:{code:'unknown_outcome',message:expect.stringMatching(/unconfirmed/i)}});
    expect(delivery).toBeUndefined();expect(wire).not.toContain('assistant_response');expect(wire).not.toContain('canvas_receipt');
  }
  expect(setUserMessageStatus).toHaveBeenCalledWith(db.state.actionId,paused?'paused':'completed',0);
  expect(db.published).toHaveBeenCalledTimes(1);
  expect(markAssistantRecoveryInFlight).toHaveBeenCalledTimes(1);
  expect(db.ordinary.auth.getUser).toHaveBeenCalledWith(db.token);
  const proof=db.rpc.mock.calls.find(([n])=>n==='inspect_native_canvas')![1].p_owner;
  expect(digest(proof)).toBe(db.state.ownerHash);
  const publicTrace=JSON.stringify([jest.mocked(start).mock.calls,db.insertAction.mock.calls,db.published.mock.calls,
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
  expect(start).not.toHaveBeenCalled();expect(provider).toHaveBeenCalledTimes(2);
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
  expect(setUserMessageStatus).toHaveBeenCalledWith(db.state.actionId,'failed',0);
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
  expect(start).not.toHaveBeenCalled();
  expect(provider).toHaveBeenCalledTimes(1);
  expect(provider.mock.calls[0][0].messages).toContainEqual({role:'user',content:message});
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
  expect(start).not.toHaveBeenCalled();expect(provider).toHaveBeenCalledTimes(4);
  expect(db.rpc.mock.calls.filter(([n])=>n==='write_native_canvas')).toHaveLength(1);
});

it.each(['slide-up for 370 ms','fade for 510 ms'])('reads the prior user instruction from ordinary history: %s',async constraint=>{
  const prior=`In my next Canvas edit use ${constraint}. Do not edit yet.`;
  const next='Repeat my instruction, add captions and animations.';
  const hint={canvas_id:db.canvas,version:1,selection:[],read_only:false};
  const send=async(message:string)=> (await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant/canvas',{
    method:'POST',headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instanceId,site_id:siteId,
      request_id:randomUUID(),message,canvas_hint:hint})}))).text();
  provider.mockResolvedValue({choices:[{finish_reason:'stop',message:{role:'assistant',content:'Private reply.'}}]});
  expect(await send(prior)).toContain('event: completed');
  expect(await send(next)).toContain('event: completed');
  const messages=provider.mock.calls[1][0].messages;
  expect(messages[0].content).toContain('INSTANCE_HISTORY_START');
  expect(messages[0].content).toContain(prior);
  expect(messages[1].content).toBe(next);
  expect(JSON.stringify(messages.slice(0,3))).not.toContain('Private reply.');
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
  expect(db.published).toHaveBeenCalledWith(expect.objectContaining({log_type:'agent_action',message:'Which document?'}));
});
