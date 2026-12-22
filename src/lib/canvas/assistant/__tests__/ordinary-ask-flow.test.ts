import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { start } from 'workflow/api';
import { createClient } from '@supabase/supabase-js';
import * as routerModule from '@/app/api/agents/tools/router/assistantProtocol';
import { POST } from '@/app/api/robots/instance/assistant/route';
import { runAssistantWorkflow } from '@/app/api/robots/instance/assistant/workflow';
import { turn, siteId, instanceId } from '@/app/api/robots/instance/assistant/__tests__/assistant-turn-fixture';
import { instanceCatalog } from '@/lib/connectors/__tests__/instance-catalog-fixture';
import { processAssistantTurn } from '@/app/api/robots/instance/assistant/assistant-turn-core';
import { prepareAssistantContext } from '@/app/api/robots/instance/assistant/steps';
import { beginRecoveryStep, checkpointRecoveryStep, prepareRecoveryStep } from '@/app/api/robots/instance/assistant/assistant-recovery-steps';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { insertUserActionLog, setUserMessageStatus } from '@/app/api/robots/instance/assistant/user-message-log';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';
import { askStorage, digest } from './ordinary-ask-storage';

// Exercise the actual HTTP admission/auth, workflow, model-facing router, live SSE callback,
// user-delegated catalog and private inference loop. Only SDK I/O and unrelated tools are fixtures.
const base = '@/app/api/robots/instance/assistant';
jest.mock('workflow/api',()=>({start:jest.fn()}));
jest.mock('workflow',()=>({getStepMetadata:()=>({attempt:1,stepId:'test-step'})}));
jest.mock('@vercel/sandbox',()=>({Sandbox:{}}));
jest.mock('@supabase/supabase-js',()=>({createClient:jest.fn()}));
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{}}));
jest.mock('@/lib/services/api-keys/ApiKeyService',()=>({ApiKeyService:{validateApiKey:async()=>({isValid:false})}}));
jest.mock('@/lib/services/embeddings-service',()=>({EmbeddingsService:{generateEmbeddings:async (s:string|string[])=>({model:'offline',embeddings:(Array.isArray(s)?s:[s]).map(()=>[1])}),cosineSimilarity:()=>0}}));
jest.mock('@/lib/services/ai/openrouter',()=>({createOpenRouterClient:jest.fn(),getOpenRouterChatModel:()=> 'offline-model'}));
jest.mock('@/lib/services/billing/openrouter-usage-billing',()=>({chargeOpenRouterUsage:jest.fn()}));
jest.mock('@/lib/services/robot-instance/assistant-recovery',()=>({assertAssistantRecoveryActive:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/steps',()=>({prepareAssistantContext:jest.fn(),bindDirectPromptAgentStep:async()=>true}));
jest.mock('@/app/api/robots/instance/assistant/plan-steps',()=>({}));
jest.mock('@/app/api/robots/instance/assistant/persist-and-fail-steps',()=>({completeUserMessageStep:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/interrupted-pause-step',()=>({}));
jest.mock('@/app/api/robots/instance/assistant/assistant-respawn-steps',()=>({}));
jest.mock('@/app/api/robots/instance/assistant/assistant-turn-core',()=>({processAssistantTurn:jest.fn()}));
jest.mock('@/app/api/robots/instance/assistant/assistant-recovery-steps',()=>({prepareRecoveryStep:jest.fn(async()=>({ok:true})),
  beginRecoveryStep:jest.fn(async()=> 'saved'),checkpointRecoveryStep:jest.fn(async()=> 'saved'),guardRecoveryStep:async()=>true}));
jest.mock('@/app/api/robots/instance/assistant/skill-selection',()=>({assistantSkillSelectionSchema:{shape:{}},approvedCommunityImport:()=>null,resolveAssistantSkillSelection:async()=>({skill_mode:'auto',skills:[]})}));
jest.mock('@/app/api/robots/instance/assistant/execution-routing',()=>({...jest.requireActual('@/app/api/robots/instance/assistant/execution-routing'),validateAssistantInferenceAdmission:async()=>true}));
jest.mock('@/app/api/robots/instance/assistant/user-message-log',()=>({insertUserActionLog:jest.fn(),setUserMessageStatus:jest.fn(async()=>true)}));

const env = process.env;
let db: ReturnType<typeof askStorage>, host: ReturnType<typeof turn>;
let workflowResult: unknown;
const provider = jest.fn(), genericCalls: unknown[] = [];
const factory = instanceCatalog({
  '@/app/api/agents/tools/router/assistantProtocol':routerModule,
  '@/lib/services/tool-execution-context':jest.requireActual('@/lib/services/tool-execution-context'),
  './canvas-tool':jest.requireActual(`${base}/canvas-tool`),
  './plan-control-tools':{planControlTools:()=>[]},
});
beforeEach(()=>{
  process.env = {...env,NEXT_PUBLIC_SUPABASE_URL:'https://db.example.invalid',NEXT_PUBLIC_SUPABASE_ANON_KEY:`sb_publishable_${randomBytes(24).toString('base64url')}`};
  jest.clearAllMocks(); provider.mockReset(); genericCalls.length=0; workflowResult=undefined;
  db=askStorage(siteId,instanceId); host=turn();
  Object.assign(supabaseAdmin,db.ordinary);
  (createClient as jest.Mock).mockImplementation(db.client);
  (createOpenRouterClient as jest.Mock).mockReturnValue({chat:{completions:{create:provider}}});
  (insertUserActionLog as jest.Mock).mockImplementation(db.insertAction);
  host.getTools.mockImplementation((...args)=>factory.getInstanceAssistantTools(...args as Parameters<typeof factory.getInstanceAssistantTools>));
  (processAssistantTurn as jest.Mock).mockImplementation(host.run);
  (prepareAssistantContext as jest.Mock).mockImplementation(async (id,message,site,user)=>({
    instance:{id,user_id:user,site_id:site},executionOptions:{site_id:site,instance_id:id,user_id:user},initialMessage:message,
    expectedResultsAmount:1,hasLinkedRequirement:false,systemPrompt:'You are Robots.',imageAssets:[],customTools:[],
  }));
  (start as jest.Mock).mockImplementation(async (run,args)=>{
    // A real workflow boundary only has serializable input and output, not the HTTP request.
    workflowResult = await run(...structuredClone(args));
    return {runId:'local-workflow',status:Promise.resolve('completed'),returnValue:Promise.resolve(structuredClone(workflowResult))};
  });
});
afterEach(()=>{process.env=env;});

async function ask(message: string, token:string|null=db.token, requestId=randomUUID()) {
  return POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant',{method:'POST',
    headers:token?{Authorization:`Bearer ${token}`}:{},
    body:JSON.stringify({instance_id:instanceId,site_id:siteId,request_id:requestId,message})}));
}

// The ordinary model does not get private tools or evidence. Discovery, describe and dispatch
// run on separate workflow turns, as they can in a real Ask. Remain useful if a tool is denied.
function ordinaryModel() {
  const replies:any[]=[];
  host.executor.mockImplementation(async (messages,_instance,options)=>{
    const tool=options.custom_tools.find((t:any)=>t.name==='tools');
    const candidates=replies[0]?.tools ?? [];
    const name=candidates.find((t:any)=>t.category==='content' && t.name==='canvas')?.name;
    const args=replies.length===0 ? {action:'search',query:'timeline captions'}
      : replies.length===1 && name ? {action:'describe',name}
      : replies.length===2 && replies[1].success ? {action:'call',name:replies[1].name,args:'{}'} : null;
    if (!args) return {isDone:true,text:'No accessible Canvas tool.',messages,canvasRequested:true}; // forged model field alone is ignored
    const reply=await tool.execute(args);
    genericCalls.push({args,reply,names:options.custom_tools.map((t:any)=>t.name)});
    replies.push(reply);
    return {isDone:false,text:'',messages:[...messages,{role:'assistant',content:null,tool_calls:[{id:`lookup${replies.length}`,type:'function',function:{name:'tools',arguments:JSON.stringify(args)}}]},
      {role:'tool',tool_call_id:`lookup${replies.length}`,content:JSON.stringify(reply)}]};
  });
  return replies;
}

function privateModel(write: boolean, beforeAnswer?: () => void) {
  const steps:string[]=[];
  provider.mockImplementation(async ({messages,tools})=>{
    const offered=tools.map((t:any)=>t.function.name);
    const previous=messages.at(-1), output=previous.role==='tool'?JSON.parse(previous.content).output:undefined;
    const call=(name:string,args:unknown)=>{
      if (!offered.includes(name)) throw Error(`Missing private operation: ${name}`);
      steps.push(name);
      return {id:`case${steps.length}`,choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:`call${steps.length}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]};
    };
    switch (steps.length) {
      case 0: return call('resolve_canvas_by_title',{title:db.title});
      case 1: return call('read_canvas',{canvas_id:output.canvas_id,version:output.head_version});
      case 2: return call('read_canvas_media_references',{canvas_id:output.canvas_id,version:output.version,layer_id:output.html.match(/data-layer-id="([^"]+)"/)[1]});
      case 3: {
        const line=output.items[0];
        if (!write) {beforeAnswer?.();steps.push('answer');return {id:'read-answer',choices:[{finish_reason:'stop',message:{role:'assistant',content:`The clip says: ${line.text}`}}]};}
        const page=JSON.parse(messages.filter((m:any)=>m.role==='tool')[1].content).output;
        const caption=`<div class="cv-layer cv-text" data-layer-id="caption" data-in="${line.timeline_from_ms}" data-out="${line.timeline_to_ms}">${line.text}</div>`;
        return call('write_on_canvas',{action:'patch',canvas_id:page.canvas_id,expected_version:page.version,changes:[{old_text:'</main>',new_text:caption+'</main>'}]});
      }
      default: throw Error('Unexpected private model replay');
    }
  });
  return steps;
}

it.each(['timed edit','read only','uncertain journal','revoked after commit'] as const)('ordinary signed-in Ask: %s',async mode=>{
  const write=mode!=='read only';
  const replies=ordinaryModel(), steps=privateModel(write);
  db.state.revokeAfterCommit=mode==='revoked after commit';
  db.state.journalAvailable=mode!=='uncertain journal';
  const message=write?`Add timeline captions from the clip transcript to my Canvas "${db.title}".`:`What does the clip say in "${db.title}"? Do not edit it.`;
  const response=await ask(message), wire=await response.text();
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  expect(replies[0]).toMatchObject({tools:expect.arrayContaining([expect.objectContaining({name:'canvas',category:'content'})])});
  expect(replies[1]).toMatchObject({success:true,name:'canvas',parameters:{type:'object',properties:{},additionalProperties:false}});
  expect(replies[2]).toMatchObject({success:true,name:'canvas',result:{status:'requested',saved:false}});
  expect(workflowResult).toEqual({execution_status:'canvas_requested',instance_id:instanceId,user_log_id:db.state.actionId});
  expect(steps).toEqual(['resolve_canvas_by_title','read_canvas','read_canvas_media_references',write?'write_on_canvas':'answer']);
  expect(start).toHaveBeenCalledTimes(1);
  expect((start as jest.Mock).mock.calls[0][0]).toBe(runAssistantWorkflow);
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
  expect(checkpointRecoveryStep).toHaveBeenCalledTimes(2); // discovery only, never private HTML, transcript or write
  expect(db.ordinary.auth.getUser).toHaveBeenCalledWith(db.token);
  const proof=db.rpc.mock.calls.find(([n])=>n==='inspect_native_canvas')![1].p_owner;
  expect(digest(proof)).toBe(db.state.ownerHash);
  const publicTrace=JSON.stringify([genericCalls, (start as jest.Mock).mock.calls[0][1],workflowResult,db.insertAction.mock.calls,db.published.mock.calls,
    jest.mocked(beginRecoveryStep).mock.calls,jest.mocked(prepareRecoveryStep).mock.calls,jest.mocked(checkpointRecoveryStep).mock.calls,(chargeOpenRouterUsage as jest.Mock).mock.calls]);
  for (const privateValue of [db.token,proof,db.canvas,db.speech,db.sourceMarker,db.asset,db.locator,'write_on_canvas','read_canvas_media_references']) {
    expect(publicTrace.includes(privateValue)).toBe(false);
  }
  expect(JSON.stringify(provider.mock.calls)).not.toContain(db.locator);
  expect(wire).not.toContain(proof);expect(wire).not.toContain(db.sourceMarker);
});

it('requires real Ask authentication before admission or inference',async()=>{
  for (const token of [null,db.token + 'invalid']) expect((await ask('Find my Canvas.',token)).status).toBe(401);
  expect(insertUserActionLog).not.toHaveBeenCalled();expect(start).not.toHaveBeenCalled();expect(db.client).not.toHaveBeenCalled();expect(provider).not.toHaveBeenCalled();
});

it('screen denial excludes Canvas from ordinary discovery and ignores a fabricated handoff',async()=>{
  db.state.blockedScreens=['canvases'];
  const replies=ordinaryModel();
  const wire=await (await ask(`Find ${db.title}.`)).text();
  expect(replies).toHaveLength(1);expect(replies[0].tools.map((t:any)=>t.name)).not.toContain('canvas');
  expect(wire).toContain('No accessible Canvas tool.');expect(wire).not.toContain('canvas_private');
  expect(provider).not.toHaveBeenCalled();expect(db.rpc).not.toHaveBeenCalled();expect(db.published).not.toHaveBeenCalled();
});

it('does not deliver the private answer when transcript permission changes during the final inference',async()=>{
  ordinaryModel();
  const steps=privateModel(false,()=>{db.state.media=false;});
  const wire=await (await ask(`Read the transcript in ${db.title}.`)).text();
  expect(steps).toEqual(['resolve_canvas_by_title','read_canvas','read_canvas_media_references','answer']);
  expect(wire).toContain('event: error');expect(wire).toContain('"execution_status":"failed"');expect(wire).not.toContain('assistant_response');
  expect(setUserMessageStatus).toHaveBeenCalledWith(db.state.actionId,'failed',0);
  expect(wire).not.toContain(db.speech);expect(JSON.stringify(db.published.mock.calls)).not.toContain(db.speech);
  expect(wire).not.toContain('canvas_receipt');expect(db.versions).toEqual([db.source]);
});

it('hands off the entire mixed request normally, without a browser command, paid dispatch or private selector in the workflow',async()=>{
  db.state.media=false;
  const hint={canvas_id:db.canvas,version:1,selection:[],read_only:false,video_layer:'take'};
  const message='Agrega captions a mi video, y pequeñas animaciones explicativas encima de la cabeza';
  ordinaryModel();
  provider.mockResolvedValue({id:'private-answer',choices:[{finish_reason:'stop',message:{role:'assistant',content:'No hay audio disponible.'}}]});
  const response=await POST(new NextRequest('https://api.example.invalid/api/robots/instance/assistant/canvas',{method:'POST',
    headers:{Authorization:`Bearer ${db.token}`},body:JSON.stringify({instance_id:instanceId,site_id:siteId,request_id:randomUUID(),
      message,canvas_hint:hint})}));
  const wire=await response.text();
  expect(workflowResult).toEqual({execution_status:'canvas_requested',instance_id:instanceId,user_log_id:db.state.actionId});
  expect((start as jest.Mock).mock.calls[0][0]).toBe(runAssistantWorkflow);
  expect(JSON.stringify(jest.mocked(start).mock.calls)).not.toContain(db.canvas);
  expect(host.executor).toHaveBeenCalled();expect(provider).toHaveBeenCalledTimes(1);
  expect(provider.mock.calls[0][0].messages).toContainEqual({role:'user',content:message});
  expect(provider.mock.calls[0][0].tools.map((t:any)=>t.function.name)).not.toContain('transcribe_canvas_video');
  expect(db.rpc.mock.calls.some(([name])=>name==='begin_native_canvas_speech')).toBe(false);
  expect(wire).toContain('No hay audio disponible.');expect(wire).not.toContain(db.asset);
  expect(db.versions).toEqual([db.source]);
});

it('a retry with the original request ID cannot repeat a private edit or replay the answer',async()=>{
  const id=randomUUID(), message=`Add captions to "${db.title}".`;
  ordinaryModel();privateModel(true);db.state.journalAvailable=false;
  const first=await (await ask(message,db.token,id)).text();
  expect(first).toContain('event: paused');expect(first).toContain('"code":"unknown_outcome"');
  db.state.status='paused';
  const second=await ask(message,db.token,id);
  expect(second.status).toBe(202);
  expect(await second.json()).toEqual({instance_id:instanceId,user_log_id:db.state.actionId,action_status:'paused',replayed:true,code:'ASSISTANT_REQUEST_RECORDED'});
  expect(start).toHaveBeenCalledTimes(1);expect(provider).toHaveBeenCalledTimes(4);
  expect(db.rpc.mock.calls.filter(([n])=>n==='write_native_canvas')).toHaveLength(1);
});
