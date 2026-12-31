import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,readFileSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { nativeCanvasCatalog } from '../native';
import { runRequestAssistant } from '@/app/api/robots/instance/assistant/request-assistant';
import { requestTools } from './request-tools';
import { createOpenRouterClient } from '@/lib/services/ai/openrouter';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';
import { ScreenError } from '../contract';
import { parseAskCanvasHint } from '../ask-hint';
import { audioCaptionCues, mapSpeech, workspaceClip } from '../timed-captions';
import { parseCanvasDocument } from '../../source-index';
import { CreditService } from '../../../services/billing/CreditService';
import { InsufficientCreditsError } from '../../../services/billing/credit-exhaustion-message';
import { transcribeAudioBuffer } from '../../../services/ai/transcribeAudio';
import { resolveExecutionRouting } from '../../../services/ai/customer-routing';

jest.mock('../../../services/ai/transcribeAudio',()=>({transcribeAudioBuffer:jest.fn()}));
jest.mock('@/lib/services/ai/openrouter',()=>({...jest.requireActual('@/lib/services/ai/openrouter'),createOpenRouterClient:jest.fn()}));
jest.mock('@/lib/services/billing/openrouter-usage-billing',()=>({chargeOpenRouterUsage:jest.fn()}));
jest.mock('@/lib/services/billing/CreditService',()=>({CreditService:{requireAssistantInferenceCredits:jest.fn(),requireCredits:jest.fn(),deductCredits:jest.fn(),PRICING:{AUDIO_TRANSCRIPTION:0.1}}}));
jest.mock('@/lib/services/robot-instance/assistant-executor-legacy',()=>({}));
jest.mock('@/lib/services/robot-instance/InstanceContextManager',()=>({}));
jest.mock('@/lib/status/telemetry',()=>({recordTelemetry:jest.fn()}));
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{}}));
jest.mock('@/lib/services/embeddings-service',()=>({EmbeddingsService:{}}));
jest.mock('../../../services/ai/customer-routing',()=>({...jest.requireActual('../../../services/ai/customer-routing'),resolveExecutionRouting:jest.fn()}));
const env=process.env,hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const [siteId,actorId,instanceId,actionId,id,asset]=Array.from({length:6},()=>randomUUID());
const routing={siteId,payer:'platform' as const}, model='gpt-transcribe';
const segments=[{start:0.5,end:1.2,text:'Hello <script> & friends'},{start:1.5,end:2,text:'Second line.'}];
let bytes:Buffer;
beforeAll(()=>{
  bytes=execFileSync(process.env.FFMPEG_PATH||'ffmpeg',['-v','error','-nostdin','-f','lavfi','-i','color=s=64x64:d=4',
    '-f','lavfi','-i','sine=frequency=500:duration=4','-c:v','mpeg4','-c:a','aac','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
});
beforeEach(()=>{
  process.env={NODE_ENV:'test',PATH:env.PATH,FFMPEG_PATH:env.FFMPEG_PATH,FFPROBE_PATH:env.FFPROBE_PATH,
    MICROSOFT_AZURE_OPENAI_ENDPOINT:'https://test-resource.openai.azure.com',
    MICROSOFT_AZURE_OPENAI_API_KEY:randomBytes(24).toString('hex'),AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT:model};
  jest.resetAllMocks();
  jest.mocked(CreditService.deductCredits).mockResolvedValue({success:true});
  jest.mocked(resolveExecutionRouting).mockResolvedValue(routing);
  jest.mocked(transcribeAudioBuffer).mockResolvedValue({success:true,model,text:'sample',segments});
});
afterEach(()=>{process.env=env;jest.restoreAllMocks();});

function fixture(mode:'bold'|'classic'|'transcript'|null='bold',options:{standalone?:boolean;message?:string;video?:Buffer;mime?:string;edit?:(html:string)=>string;selected?:string;omit?:boolean;action?:string}={}) {
  const turn=options.action??actionId;
  const video=options.video??bytes;
  const info={id:asset,digest:hash(video),bytes:video.length,mime:options.mime??'video/mp4',object_id:randomUUID(),object_version:'1'};
  const original=`<main class="cv-stage" data-cv-runtime="1" data-duration-ms="54000" data-width="1080" data-height="1920"><div class="cv-layer cv-video" data-layer-id="take" data-in="1000" data-out="3500" data-media-offset-ms="300" data-workspace-video="${asset}:${info.digest}"></div><div class="cv-layer cv-text" data-layer-id="title">Title</div></main>`;
  const html=options.edit?.(original)??original;
  const context=options.standalone?undefined:parseAskCanvasHint({canvas_id:id,version:13,selection:options.selected?[{kind:'layer',id:options.selected}]:[],read_only:false,
    ...(options.omit && {omit_selection:true}),...(mode && {video_layer:'take'})});
  const receipt={canvas_id:id,version:14,changed:true,saved:true,editor_path:`/canvas/${id}?version=14`};
  const saved={html:''},state={site_id:siteId,actor_id:actorId,instance_id:instanceId,action_id:turn,assets:true,media:true,transcription:undefined as boolean|undefined};
  const grant=jest.fn(async()=>({claimed:true,operation_id:randomUUID()}));
  const downloadVideo=jest.fn(async()=>video);
  const previousAttempt=jest.fn(async():Promise<unknown>=>undefined);
  const rpc=jest.fn(async(name:string,args:Record<string,any>)=>{
    if(name==='inspect_native_canvas')return state;
    if(name==='inspect_native_canvas_retry')return previousAttempt();
    if(name==='native_canvas_title')return [{canvas_id:id,title:'Take',head_version:13}];
    if(name==='canvas_collection')return {permissions:{update:true,insert:true},items:[{canvas_id:id,title:'Take',head_version:saved.html?14:13}],next_cursor:null};
    if(name==='canvas_snapshot'){
      const version=args.p_version??(saved.html?14:13);
      const body=version===14?saved.html:html;
      return {canvas_id:id,version,head_version:saved.html?14:13,html:body,sha256:hash(body),bytes:Buffer.byteLength(body),runtime_version:'1',duration_ms:54000,archived_at:null,permissions:{update:true}};
    }
    if(name==='canvas_workspace_videos')return [info];
    if(name==='claim_native_canvas_audio')return grant();
    if(name==='write_native_canvas'){saved.html=args.p_command.html;return receipt;}
    if(name==='canvas_operation')return receipt;
    throw Error('Unexpected RPC');
  });
  const step=jest.fn();
  const input={context,signal:new AbortController().signal,assertActive:async()=>{},message:options.message??(mode==='transcript'?'Transcribe el video':
    'agrégame captions al video, y mete animaciones en la parte superior explicando lo que hablo en el video')};
  const catalog=nativeCanvasCatalog({actor:actorId,rpc,downloadVideo,verify:async()=>{},visibleCanvases:async()=>true,assets:async()=>[]},
    {siteId,instanceId,actorId,actionId:turn,ownerProof:randomBytes(32).toString('hex'),...input,live:{routing,assertActive:input.assertActive,step}},input.signal);
  const find=async(name:string)=>(await catalog.inspect()).find(t=>t.name===name);
  async function call(name:string,args:object) {
    const tool=await find(name);if(!tool)throw new ScreenError('transcription_disabled');
    const result=await tool.execute(args);if(!result.ok)throw new ScreenError(result.error.code);return result.output;
  }
  async function run(){
    const output=await call('transcribe_canvas_video',{operation:'new',mode});
    if(mode==='transcript')return {text:output.text,receipt:undefined};
    await call('read_canvas',{canvas_id:id,version:13});
    await call('write_on_canvas',{action:'apply_captions',canvas_id:id,expected_version:13});
    return {text:'',receipt:await catalog.receipt()};
  }
  return {grant,downloadVideo,html,saved,info,state,step,rpc,run,find,call,catalog,input,previousAttempt};
}
const response=(content:string)=>({id:randomUUID(),choices:[{finish_reason:'stop',message:{role:'assistant',content}}]});
function callTool(name:string,args:object,action='call') {
  return {id:randomUUID(),choices:[{finish_reason:'tool_calls',message:{role:'assistant',tool_calls:[{id:randomUUID(),type:'function',
    function:{name:'tools',arguments:JSON.stringify({action,name,args:JSON.stringify(args)})}}]}}]};
}
function assistant(f:ReturnType<typeof fixture>,history:string, message:string, reply:(messages:any[])=>unknown, get?:jest.Mock) {
  const provider=jest.fn(async (payload:any)=>reply(structuredClone(payload.messages)));
  jest.mocked(createOpenRouterClient).mockReturnValue({get,chat:{completions:{create:provider}}} as any);
  const result=runRequestAssistant({
    context:{systemPrompt:`You are Robots. Prior instructions: ${history}`,
      executionOptions:{instance_id:instanceId,site_id:siteId,user_id:actorId,provider:'openrouter',ai_model:'openai/gpt-6.3-astra',use_sdk_tools:false},
      executionRouting:routing,initialMessage:message,instance:{id:instanceId},imageAssets:[],hasLinkedRequirement:false,expectedResultsAmount:1,customTools:[]},
    signal:f.input.signal,assertActive:f.input.assertActive,receipt:f.catalog.receipt,validateCompletion:f.catalog.validateCompletion,tools:requestTools(f.catalog,siteId,actorId),
    messages:[{role:'user',content:message}],
  });
  return {provider,result};
}

it('recovers accepted usage by ID before a single settlement, without replaying the model',async()=>{
  const f=fixture(null),id=`gen-${randomUUID()}`,model='openai/gpt-6.3-astra';
  const get=jest.fn().mockResolvedValue({data:{id,model,total_cost:0.012,is_byok:false}});
  const {result,provider}=assistant(f,'','Inspect the Canvas',()=>({...response('Ready'),id,model}),get);
  await expect(result).resolves.toMatchObject({text:'Ready'});
  expect(get).toHaveBeenCalledTimes(1);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(1);
  expect(chargeOpenRouterUsage).toHaveBeenCalledWith(expect.objectContaining({siteId,generationId:id,usage:{cost:0.012,is_byok:false}}));
});

it('reports unconfirmed inference billing without replaying the model or attempting a write',async()=>{
  const f=fixture(null);
  jest.mocked(chargeOpenRouterUsage).mockRejectedValueOnce(new Error('unconfirmed'));
  const {result,provider}=assistant(f,'','Inspect the Canvas',()=>response('Not deliverable'));
  await expect(result).rejects.toMatchObject({code:'inference_billing_unconfirmed'});
  expect(provider).toHaveBeenCalledTimes(1);
  expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(1);
  expect(f.rpc.mock.calls.some(([name])=>name==='write_native_canvas')).toBe(false);
});

it.each([['slide-up',370,40],['fade',510,170]])('retains %s from previous instructions and saves captions plus animation in one revision',async(transition,duration,y)=>{
  const f=fixture(null), prior=`Use ${transition} for ${duration} ms at y=${y}. Do not edit or transcribe yet.`;
  const first=assistant(f,'',prior,()=>response('Understood.'));
  await first.result;
  expect(f.grant).not.toHaveBeenCalled();expect(f.saved.html).toBe('');
  const followup='Vuelve a ejecutar mi indicación, agrega captions y animaciones';
  const observed:string[]=[];
  const {provider,result}=assistant(f,first.provider.mock.calls[0][0].messages[1].content,followup,messages=>{
    const previous=messages.at(-1);
    if(previous.role==='user')return callTool('read_screen_context',{});
    const reply=JSON.parse(previous.content);observed.push(reply.name);
    const output=reply.result?.output;
    if(reply.name==='read_screen_context' && output.video_count===1 && output.videos[0].workspace)return callTool('read_canvas',{canvas_id:id});
    if(reply.name==='read_canvas' && output.html===f.html)return callTool('transcribe_canvas_video',{operation:'new',mode:'classic'});
    if(reply.name==='transcribe_canvas_video' && output.items[0].text===segments[0].text)return callTool('write_on_canvas',{},'describe');
    if(reply.name==='write_on_canvas' && output?.saved)return response('Saved the captions and overlay.');
    if(reply.name==='write_on_canvas' && JSON.stringify(reply.parameters).includes('apply_captions')) {
      const [,effect,ms,top]=messages[0].content.match(/Use (\S+) for (\d+) ms at y=(\d+)/);
      const line=JSON.parse(messages.at(-3).content).result.output.items[0];
      return callTool('write_on_canvas',{canvas_id:id,expected_version:13,action:'apply_captions',changes:[{old_text:'</main>',
        new_text:`<div class="cv-layer cv-text" data-layer-id="note" style="--y:${top}px" data-enter="${effect}" data-enter-ms="${ms}" data-in="${line.timeline_from_ms}" data-out="${line.timeline_to_ms}">Explanation</div></main>`}]});
    }
    return response('No verified result');
  });
  expect(await result).toMatchObject({receipt:{version:14}});
  expect(observed).toEqual(['read_screen_context','read_canvas','transcribe_canvas_video','write_on_canvas','write_on_canvas']);
  expect(provider).toHaveBeenCalledTimes(6);expect(chargeOpenRouterUsage).toHaveBeenCalledTimes(7);
  expect(f.grant).toHaveBeenCalledTimes(1);expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
  expect(f.rpc.mock.calls.filter(([n])=>n==='write_native_canvas')).toHaveLength(1);
  expect(parseCanvasDocument(f.saved.html).layers.slice(2)).toMatchObject([
    {id:'note',y,inMs:1500,outMs:2200,attrs:{'data-enter':transition,'data-enter-ms':String(duration)}},{text:segments[0].text},{text:segments[1].text}]);
});
it('does not present staged captions or a model claim as a save',async()=>{
  const f=fixture(null);
  const {result}=assistant(f,'',f.input.message,messages=>messages.at(-1).role==='user'
    ? callTool('transcribe_canvas_video',{operation:'new',mode:'classic'}) : response('I saved the captions.'));
  await expect(result).rejects.toMatchObject({code:'captions_not_saved'});
  expect(f.grant).toHaveBeenCalledTimes(1);expect(f.saved.html).toBe('');
});
it('does not dispatch just because an editable video accompanies a question about captions',async()=>{
  const message='¿Cómo cambio el color de los captions existentes? No transcribas.',f=fixture(null,{message});
  const {provider,result}=assistant(f,'',message,()=>response('Selecciona la capa de texto.'));
  expect((await result).text).toBe('Selecciona la capa de texto.');
  expect(provider.mock.calls[0][0].messages[1]).toEqual({role:'user',content:message});
  expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();expect(f.saved.html).toBe('');
});
it('does not accept an incomplete read or a change to the original clip during a combined edit',async()=>{
  const f=fixture();await f.call('transcribe_canvas_video',{operation:'new',mode:'classic'});
  const save={action:'apply_captions',canvas_id:id,expected_version:13};
  await expect(f.call('write_on_canvas',save)).rejects.toMatchObject({code:'stale_selection'});
  await f.call('read_canvas',{canvas_id:id});
  await expect(f.call('write_on_canvas',{...save,changes:[{old_text:'data-in="1000"',new_text:'data-in="800"'}]})).rejects.toMatchObject({code:'invalid_binding'});
  expect(f.grant).toHaveBeenCalledTimes(1);expect(f.saved.html).toBe('');
});
it('keeps speech available after a read but never dispatches twice, even through a stale reference',async()=>{
  const f=fixture(),tool=await f.find('transcribe_canvas_video');
  expect(tool?.effect).toBe('write');
  await f.call('read_canvas',{canvas_id:id});
  expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
  await f.call('transcribe_canvas_video',{operation:'new',mode:'classic'});
  expect(await f.find('transcribe_canvas_video')).toBeUndefined();
  expect(await tool!.execute({operation:'new',mode:'classic'})).toMatchObject({ok:false});
  expect(f.downloadVideo).toHaveBeenCalledTimes(1);expect(f.grant).toHaveBeenCalledTimes(1);
});
it('rejects browser commands, read-only speech selectors and tool-supplied prices',async()=>{
  const hint={canvas_id:id,version:13,read_only:false,selection:[]};
  expect(()=>parseAskCanvasHint({...hint,speech:{layer:'take',mode:'bold'}})).toThrow();
  expect(()=>parseAskCanvasHint({...hint,read_only:true,video_layer:'take'})).toThrow();
  const f=fixture();await expect(f.call('transcribe_canvas_video',{operation:'new',mode:'bold',price:0})).rejects.toMatchObject({code:'invalid_input'});
  expect(f.grant).not.toHaveBeenCalled();
});
it('rechecks source access before delivering private text to another inference or saving',async()=>{
  const f=fixture();await f.call('transcribe_canvas_video',{operation:'new',mode:'classic'});
  f.info.object_version='2';await expect(f.catalog.inspect()).rejects.toMatchObject({code:'asset_unavailable'});
  expect(f.saved.html).toBe('');
});
it('decodes the actual trimmed clip and verifies the new timed revision without replacing unrelated layers',async()=>{
  const f=fixture();expect(await f.run()).toMatchObject({receipt:{version:14},text:''});
  expect(f.grant).toHaveBeenCalledTimes(1);expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
  expect(jest.mocked(transcribeAudioBuffer).mock.calls[0][0]).toMatchObject({executionRouting:routing,contentType:'audio/wav'});
  expect(f.saved.html.startsWith(f.html.slice(0,-7))).toBe(true);
  expect(f.saved.html).not.toContain('<script>');
  expect(parseCanvasDocument(f.saved.html).layers.slice(2)).toMatchObject([{text:segments[0].text,inMs:1500,outMs:2200},{text:segments[1].text,inMs:2500,outMs:3000}]);
  expect(f.step.mock.calls.flat()).toEqual(['clip','speech','captions','verified']);
  await expect(f.run()).rejects.toThrow();expect(f.grant).toHaveBeenCalledTimes(1);
});
it('uses the same plain text response as Gear for private transcripts without editing',async()=>{
  jest.mocked(transcribeAudioBuffer).mockResolvedValue({success:true,model,text:'Hello from Gear'});
  const f=fixture('transcript');expect(await f.run()).toEqual({text:'Hello from Gear',receipt:undefined});expect(f.saved.html).toBe('');
  expect(jest.mocked(transcribeAudioBuffer).mock.calls[0][0]).not.toHaveProperty('timedSegments');
});
it('saves captions with interactive speech alone, without enabling background media',async()=>{
  const f=fixture('classic');f.state.media=false;f.state.transcription=true;
  expect(await f.run()).toMatchObject({receipt:{version:14}});
  expect(f.grant).toHaveBeenCalledTimes(1);
  expect(CreditService.deductCredits).toHaveBeenCalledTimes(1);
  expect(CreditService.deductCredits).toHaveBeenCalledWith(siteId,0.1,'audio_transcription',expect.any(String),
    {operation_id:jest.mocked(transcribeAudioBuffer).mock.calls[0][0].operationId});
  expect(jest.mocked(transcribeAudioBuffer).mock.calls[0][1]?.AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT).toBe(model);
});
it.each([`Caption /canvas/${id}`, 'Caption "Take"','Caption Take','Caption my only Canvas'])('uses a verified standalone target without an editor: %s',async message=>{
  const f=fixture('classic',{standalone:true,message});
  if(message.includes('Take'))await f.call('resolve_canvas_by_title',{title:'Take'});
  if(message.includes('only'))await f.call('list_canvases',{});
  expect((await f.find('transcribe_canvas_video'))?.description).toContain('read_canvas');
  await expect(f.run()).rejects.toMatchObject({code:message.includes('/canvas/')?'canvas_link_read_required':'canvas_read_required'});
  expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
  await f.call('read_canvas',{canvas_id:id,version:13});
  await expect(f.run()).resolves.toMatchObject({receipt:{version:14}});
  expect(CreditService.deductCredits).toHaveBeenCalledTimes(1);
});
it('never bills for discovery, a partial match or a historical link',async()=>{
  for(const message of ['Find my video',`Inspect /canvas/${id}?version=13`]) {
    const f=fixture('classic',{standalone:true,message});
    if(!message.includes('/canvas/'))await f.call('list_canvases',{query:'Ta'});
    await f.call('read_canvas',{canvas_id:id,version:13});
    if(message.includes('/canvas/'))expect(await f.find('transcribe_canvas_video')).toBeUndefined();
    else await expect(f.run()).rejects.toMatchObject({code:'canvas_read_required'});
    expect(f.grant).not.toHaveBeenCalled();expect(f.downloadVideo).not.toHaveBeenCalled();
  }
  expect(CreditService.deductCredits).not.toHaveBeenCalled();
});
it('uses Team Access, not separate media enrollment, and denies blocked Assets before download',async()=>{
  const allowed=fixture(),blocked=fixture();
  allowed.state.media=false;allowed.state.transcription=false;blocked.state.assets=false;
  await expect(allowed.run()).resolves.toMatchObject({receipt:{version:14}});
  await expect(blocked.run()).rejects.toMatchObject({code:'transcription_disabled'});
  expect(blocked.downloadVideo).not.toHaveBeenCalled();expect(blocked.grant).not.toHaveBeenCalled();
  expect(CreditService.deductCredits).toHaveBeenCalledTimes(1);
});
it('never dispatches after a credit refusal or unconfirmed charge',async()=>{
  jest.mocked(CreditService.requireCredits).mockRejectedValueOnce(new InsufficientCreditsError('Shortage'));
  await expect(fixture().run()).rejects.toMatchObject({code:'insufficient_credits'});
  expect(CreditService.deductCredits).not.toHaveBeenCalled();
  jest.mocked(CreditService.deductCredits).mockResolvedValueOnce({success:false});
  const f=fixture();
  await expect(f.run()).rejects.toMatchObject({code:'transcription_unconfirmed'});
  await expect(f.run()).rejects.toThrow();
  expect(CreditService.deductCredits).toHaveBeenCalledTimes(1);
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});
it.each(['MICROSOFT_AZURE_OPENAI_ENDPOINT','MICROSOFT_AZURE_OPENAI_API_KEY','AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT'])('reports missing Azure configuration (%s) before reading audio or billing',async key=>{
  delete process.env[key];const f=fixture();
  await expect(f.run()).rejects.toMatchObject({code:'transcription_unavailable'});
  expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});
it('checks actual routing storage even without a rollout flag and fails closed before billing',async()=>{
  jest.mocked(resolveExecutionRouting).mockRejectedValueOnce(Error('Unavailable'));
  const f=fixture();await expect(f.run()).rejects.toMatchObject({code:'transcription_unavailable'});
  expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});
it('rejects a payer change after decoding and before the grant',async()=>{
  jest.mocked(resolveExecutionRouting).mockResolvedValueOnce(routing).mockResolvedValueOnce(routing)
    .mockResolvedValueOnce({...routing,payer:'customer',connectionId:randomUUID(),credentialVersion:1,policyVersion:1});
  const f=fixture();await expect(f.run()).rejects.toMatchObject({code:'transcription_disabled'});
  expect(f.step).toHaveBeenCalledWith('clip');expect(f.grant).not.toHaveBeenCalled();
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});
it('respects explicitly omitted selection, changed bytes, blocked Assets and changed payers before charging',async()=>{
  const denied=fixture(null,{omit:true}),changed=fixture(),off=fixture(),customer=fixture();
  off.state.assets=false;changed.downloadVideo.mockResolvedValueOnce(Buffer.alloc(bytes.length));
  for(const f of [denied,changed,off]){await expect(f.run()).rejects.toThrow();expect(f.grant).not.toHaveBeenCalled();}
  expect(changed.downloadVideo).toHaveBeenCalledTimes(1);
  jest.mocked(resolveExecutionRouting).mockResolvedValue({...routing,payer:'customer',connectionId:randomUUID(),credentialVersion:1,policyVersion:1});
  await expect(customer.run()).rejects.toThrow();expect(customer.grant).not.toHaveBeenCalled();
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});
it('never replaces invalid provider segments with estimates, retries or saves',async()=>{
  const f=fixture();jest.mocked(transcribeAudioBuffer).mockResolvedValue({success:true,model,text:'No timing',segments:[]});
  await expect(f.run()).rejects.toMatchObject({code:'timing_unavailable'});
  expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);expect(f.saved.html).toBe('');
  const {clip}=workspaceClip(f.html,'take',[]);
  for(const raw of [[...segments].reverse(),[{start:0,end:10,text:'outside'}],[]])expect(()=>mapSpeech(raw,clip,2500)).toThrow();
  expect(workspaceClip(f.html,undefined,['title']).clip.id).toBe('take');
});

it.each(['provider_segments','estimated_audio'])('maps delayed audio inside a 54s vertical video without charging for the gap (%s)',async timing=>{
  const dir=mkdtempSync(join(tmpdir(),'canvas-vertical-')),path=join(dir,'clip.mp4');
  try {
    execFileSync(env.FFMPEG_PATH||'ffmpeg',['-v','error','-nostdin','-f','lavfi','-i','color=s=1080x1920:r=4:d=54',
      '-itsoffset','0.25','-f','lavfi','-i','sine=frequency=480:duration=53.53','-c:v','mpeg4','-threads','1','-c:a','aac',path]);
    const f=fixture(null,{video:readFileSync(path),selected:'title',edit:html=>html.replace('data-in="1000" data-out="3500" data-media-offset-ms="300"','data-in="0" data-out="54000"')});
    const text='Esto es una frase de prueba para el video. '.repeat(18).trim();
    if(timing==='estimated_audio')jest.mocked(transcribeAudioBuffer).mockResolvedValueOnce({success:true,model,text});
    const out=await f.call('transcribe_canvas_video',{operation:'new',mode:'classic'});
    expect(out.timing).toBe(timing);
    const offset=timing==='provider_segments'?500:0;
    expect(out.items[0].timeline_from_ms).toBeGreaterThan(200+offset);
    expect(out.items[0].timeline_from_ms).toBeLessThanOrEqual(250+offset);
    if(timing==='estimated_audio'){
      expect(out.items.map((item:{text:string})=>item.text).join(' ')).toBe(text);
      expect(out.items.at(-1).timeline_to_ms).toBeLessThanOrEqual(54000);
      expect(out.items.at(-1).timeline_to_ms).toBeGreaterThan(53000);
    }
    expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
    const duration=f.rpc.mock.calls.find(([n])=>n==='claim_native_canvas_audio')![1].p_duration_ms as number;
    expect(CreditService.deductCredits).toHaveBeenCalledTimes(1);
    expect(jest.mocked(CreditService.deductCredits).mock.calls[0][1]).toBe(0.1);
    expect(duration).toBeGreaterThan(53500);expect(duration).toBeLessThan(53600);
    expect(f.grant).toHaveBeenCalledTimes(1);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

it('returns ambiguous targets for inspection, accepts a matching layer and never retargets an explicit pick',async()=>{
  const edit=(html:string)=>html.replace('</main>',html.match(/<div class="cv-layer cv-video".*?<\/div>/)![0].replace('"take"','"second"')+'</main>');
  const f=fixture(null,{edit});
  await expect(f.call('transcribe_canvas_video',{operation:'new',mode:'bold'})).rejects.toMatchObject({code:'clip_ambiguous'});
  expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
  expect((await f.call('read_screen_context',{})).video_count).toBe(2);
  expect(await f.call('transcribe_canvas_video',{operation:'new',mode:'bold',layer_id:'second'})).toMatchObject({layer_id:'second'});
  const pinned=fixture(null,{edit,selected:'take'});
  await expect(pinned.call('transcribe_canvas_video',{operation:'new',mode:'classic',layer_id:'second'})).rejects.toMatchObject({code:'clip_unavailable'});
  expect(pinned.downloadVideo).not.toHaveBeenCalled();
  const hidden=fixture(null,{selected:'take',edit:html=>edit(html).replace('"take"','"take" data-hidden="true"')});
  await expect(hidden.call('transcribe_canvas_video',{operation:'new',mode:'classic',layer_id:'take'})).rejects.toMatchObject({code:'clip_unavailable'});
  expect(hidden.downloadVideo).not.toHaveBeenCalled();
});

it('uses actual decoded speech duration for WebM padding and rejects substantial audio loss',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'canvas-webm-'));
  try {
    for(const seconds of [3,1]){
      const path=join(dir,`${seconds}.webm`);
      execFileSync(env.FFMPEG_PATH||'ffmpeg',['-v','error','-nostdin','-f','lavfi','-i','color=s=64x64:r=5:d=3',
        '-f','lavfi','-i',`sine=frequency=400:duration=${seconds}`,'-c:v','libvpx','-threads','1','-c:a','libopus',path]);
      const f=fixture(null,{video:readFileSync(path),mime:'video/webm',edit:html=>html.replace('data-in="1000" data-out="3500" data-media-offset-ms="300"','data-in="0" data-out="54000"')});
      if(seconds===3){
        await f.call('transcribe_canvas_video',{operation:'new',mode:'bold'});
        const duration=f.rpc.mock.calls.find(([n])=>n==='claim_native_canvas_audio')![1].p_duration_ms as number;
        expect(duration).toBeGreaterThanOrEqual(2990);expect(duration).toBeLessThanOrEqual(3008);
      }else{
        await expect(f.call('transcribe_canvas_video',{operation:'new',mode:'bold'})).rejects.toMatchObject({code:'audio_decode_failed'});
        expect(f.grant).not.toHaveBeenCalled();
      }
    }
  }finally{rmSync(dir,{recursive:true,force:true});}
});

it('anchors display cues to measured audio, respecting trim, pauses, and unusable signal',()=>{
  const {clip}=workspaceClip(fixture().html,'take',[]);
  const pcm=Buffer.alloc(2500*32),phrase='Esto es una prueba breve.';
  pcm.fill(10,200*32,800*32);pcm.fill(10,1600*32,2200*32);
  expect(audioCaptionCues(`${phrase} ${phrase}`,pcm,clip)).toEqual([
    {from:1200,to:1800,text:phrase,estimated:true},{from:2600,to:3200,text:phrase,estimated:true},
  ]);
  expect(()=>audioCaptionCues('Missing audio',Buffer.alloc(32000),clip)).toThrow();
  expect(()=>audioCaptionCues('bad\0text',pcm,clip)).toThrow();
});

it('saves animation and captions with one Gear text-only response and one charge',async()=>{
  const text='Hoy te cuento cómo funciona. Esta es la segunda parte.';
  jest.mocked(transcribeAudioBuffer).mockResolvedValueOnce({success:true,model,text});
  const f=fixture(null,{message:'mete animaciones y captions porfa'});
  const {result}=assistant(f,'',f.input.message,messages=>{
    const previous=messages.at(-1);
    if(previous.role==='user')return callTool('read_canvas',{canvas_id:id});
    const {name,result}=JSON.parse(previous.content);
    if(name==='read_canvas' && result.output?.html===f.html)return callTool('transcribe_canvas_video',{operation:'new',mode:'classic'});
    if(name==='transcribe_canvas_video' && result.output?.timing==='estimated_audio') {
      return callTool('write_on_canvas',{canvas_id:id,expected_version:13,action:'apply_captions',changes:[{
        old_text:'data-layer-id="title"',new_text:'data-layer-id="title" data-enter="fade" data-enter-ms="500"'}]});
    }
    return response(result.output?.saved?'Animación y subtítulos con tiempos aproximados.':'No guardado.');
  });
  await expect(result).resolves.toMatchObject({receipt:{version:14},text:'Animación y subtítulos con tiempos aproximados.'});
  const layers=parseCanvasDocument(f.saved.html).layers;
  expect(layers[1].attrs['data-enter']).toBe('fade');
  expect(layers[2].name).toContain('approx. sync');
  expect(layers.slice(2).map(l=>l.text).join(' ')).toBe(text);
  expect(f.grant).toHaveBeenCalledTimes(1);expect(CreditService.deductCredits).toHaveBeenCalledTimes(1);
  expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
  expect(jest.mocked(transcribeAudioBuffer).mock.calls[0][0]).not.toHaveProperty('timedSegments');
  expect(await f.find('transcribe_canvas_video')).toBeUndefined();
});

it('keeps the agent working on evidence after a decoder failure instead of demanding selection',async()=>{
  process.env.FFPROBE_PATH=join(tmpdir(),randomUUID());
  const f=fixture();
  const {result}=assistant(f,'',f.input.message,messages=>{
    if(messages.at(-1).role==='user')return callTool('transcribe_canvas_video',{operation:'new',mode:'classic'});
    const code=JSON.parse(messages.at(-1).content).result.error.code;
    return response(code==='decoder_unavailable'?'Encontré el video, pero el decodificador no está disponible.':'Unexpected error');
  });
  expect((await result).text).toContain('decodificador');expect(f.grant).not.toHaveBeenCalled();expect(transcribeAudioBuffer).not.toHaveBeenCalled();
  expect(await f.find('transcribe_canvas_video')).toBeUndefined();expect(await f.find('read_canvas')).toBeDefined();
});

// The scripted Assistant chooses inspection, not transcription. This verifies
// the host does not infer an effect; live model intent requires separate QA.
it.each(['No transcribas.', 'Add captions. Do not transcribe.', 'Change the color of the captions',
  'How do I add captions?', 'Maybe transcribe it', 'Do it again',
  'Add captions without charging me', 'Add captions from the existing transcript',
  'Agrega captions usando la transcripción', 'Add captions using my SRT', 'Add captions, don’t send audio',
  'Transcribe the video only if it is free','Agrega captions, pero no gastes créditos'])('preserves the instruction and never dispatches speech on inspection: %s',async message=>{
  const f=fixture(null,{message});
  const {provider,result}=assistant(f,'Add captions',message,m=>m.at(-1).role==='user'
    ?callTool('read_screen_context',{}):response('No changes made.'));
  expect(await result).toMatchObject({text:'No changes made.'});
  expect(provider.mock.calls[0][0].messages[1]).toEqual({role:'user',content:message});
  expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});
it.each(['Repeat my instruction, add captions and animations.', 'Vuelve a ejecutar mi indicación, agrega captions y animaciones',
  'Solo agrega captions', '¿Puedes agregar captions?', 'Quiero que le pongas subtítulos', 'Agrega captions como los de ayer',
  'Añade captions al vídeo “Mete pauta”', 'Ponle subtítulos y no cambies el color', 'Sí, agrega captions',
  'Haz que aparezca lo que digo en pantalla', '発言に合わせて字幕を入れてください',
  'Ponle subtítulos al clip en naranja, con animaciones arriba de 410 ms', 'Animate the headline and add captions below the speaker'])('accepts a single read, speech and combined edit batch: %s',async message=>{
  const f=fixture(null,{message});
  const batch=callTool('read_canvas',{canvas_id:id});
  const overlay='<div class="cv-layer cv-text" data-layer-id="note" data-enter="slide-up" data-enter-ms="370">Explanation</div>';
  for(const call of [callTool('transcribe_canvas_video',{operation:'new',mode:'classic'}),callTool('write_on_canvas',{action:'apply_captions',canvas_id:id,expected_version:13,changes:[{old_text:'</main>',new_text:overlay+'</main>'}]})])
    batch.choices[0].message.tool_calls.push(...call.choices[0].message.tool_calls);
  const {result}=assistant(f,'',message,m=>m.at(-1).role==='user'?batch:response('No further work'));
  expect(await result).toMatchObject({receipt:{version:14}});
  expect(f.grant).toHaveBeenCalledTimes(1);expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
  expect(f.rpc.mock.calls.filter(([n])=>n==='write_native_canvas')).toHaveLength(1);
  expect(f.saved.html).toContain(overlay);expect(parseCanvasDocument(f.saved.html).layers).toHaveLength(5);
});

it.each(['Vuélvelo a intentar porfa','Dale otra vez','Noch einmal bitte'])('an unverified retry is terminal even with a new call in the same batch: %s',async message=>{
    const f=fixture(null,{message});
    expect(await f.find('transcribe_canvas_video')).toBeDefined();
    const batch=callTool('transcribe_canvas_video',{operation:'retry',mode:'bold'});
    batch.choices[0].message.tool_calls.push(...callTool('transcribe_canvas_video',{operation:'new',mode:'bold'}).choices[0].message.tool_calls);
    const {result}=assistant(f,'Add captions',message,()=>batch);
    await expect(result).rejects.toMatchObject({code:'speech_retry_unverified'});
    expect(f.previousAttempt).toHaveBeenCalledTimes(1);
    expect(f.catalog.retryFingerprint()).toBeUndefined();
    expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
});

it.each([['charged','speech_retry_charged'],['claimed','speech_retry_pending'],[null,'speech_retry_unverified']] as const)(
  'reconciles %s on a standalone follow-up before audio, even if a new call follows',async(evidence,code)=>{
    const f=fixture(null,{standalone:true,message:'no se logró en la anterior, rehazla'});
    f.previousAttempt.mockResolvedValue(evidence);
    const retry={operation:'retry',mode:'classic'};
    await expect(f.call('transcribe_canvas_video',retry)).rejects.toMatchObject({code:'canvas_read_required'});
    expect(f.previousAttempt).not.toHaveBeenCalled();
    await f.call('resolve_canvas_by_title',{title:'Take'});
    await f.call('read_canvas',{canvas_id:id,version:13});
    const batch=callTool('transcribe_canvas_video',retry);
    batch.choices[0].message.tool_calls.push(...callTool('transcribe_canvas_video',{...retry,operation:'new'}).choices[0].message.tool_calls);
    await expect(assistant(f,'Add captions',f.input.message,()=>batch).result).rejects.toMatchObject({code});
    expect(f.previousAttempt).toHaveBeenCalledTimes(1);expect(f.catalog.retryFingerprint()).toBeUndefined();
    expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
    expect(CreditService.deductCredits).not.toHaveBeenCalled();expect(transcribeAudioBuffer).not.toHaveBeenCalled();
  });

it('cannot relabel a premature retry as new after resolving a title',async()=>{
  const f=fixture(null,{standalone:true});
  await expect(f.call('transcribe_canvas_video',{operation:'retry',mode:'bold'})).rejects.toMatchObject({code:'canvas_read_required'});
  await f.call('resolve_canvas_by_title',{title:'Take'});
  await f.call('read_canvas',{canvas_id:id});
  await expect(f.call('transcribe_canvas_video',{operation:'new',mode:'bold'})).rejects.toMatchObject({code:'speech_retry_unverified'});
  expect(f.catalog.retryFingerprint()).toBeUndefined();expect(f.grant).not.toHaveBeenCalled();
  expect(f.downloadVideo).not.toHaveBeenCalled();expect(CreditService.deductCredits).not.toHaveBeenCalled();
});

it('a retry after a failure before tool selection uses the admitted clip, not the wording',async()=>{
  const first=fixture(null,{message:'Quiero ver en pantalla lo que digo'});
  await first.call('read_screen_context',{});
  const retry=fixture(null,{message:'Dale otra vez',action:randomUUID()});
  retry.previousAttempt.mockResolvedValue({id:actionId,fingerprint:first.catalog.retryFingerprint()!});
  await retry.call('transcribe_canvas_video',{operation:'retry',mode:'classic'});
  expect(retry.grant).toHaveBeenCalledTimes(1);
});

it('a conversational retry can resume only the same pre-grant operation, never a different clip or mode',async()=>{
  const first=fixture(null,{message:'Vuelve a ejecutar mi indicación, agrega captions y animaciones'});
  first.downloadVideo.mockResolvedValueOnce(Buffer.alloc(bytes.length));
  await expect(first.call('transcribe_canvas_video',{operation:'new',mode:'bold'})).rejects.toMatchObject({code:'asset_unavailable'});
  expect(first.grant).not.toHaveBeenCalled();
  const fingerprint=first.catalog.retryFingerprint()!;
  expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
  const retry=fixture(null,{message:'Vuélvelo a intentar porfa',action:randomUUID()});
  retry.previousAttempt.mockResolvedValue({id:actionId,fingerprint});
  const wrongMode=fixture(null,{message:'Try again',action:randomUUID()});
  wrongMode.previousAttempt.mockResolvedValue({id:actionId,fingerprint});
  await expect(wrongMode.call('transcribe_canvas_video',{operation:'retry',mode:'transcript'})).rejects.toMatchObject({code:'speech_retry_unverified'});
  expect(wrongMode.downloadVideo).not.toHaveBeenCalled();
  const other=fixture(null,{message:'Try again',action:randomUUID(),edit:source=>source.replace('"take"','"second"')});
  other.previousAttempt.mockResolvedValue({id:actionId,fingerprint});
  await expect(other.call('transcribe_canvas_video',{operation:'retry',mode:'bold'})).rejects.toMatchObject({code:'speech_retry_unverified'});
  expect(other.downloadVideo).not.toHaveBeenCalled();
  await retry.call('transcribe_canvas_video',{operation:'retry',mode:'classic'});
  expect(retry.grant).toHaveBeenCalledTimes(1);expect(retry.catalog.retryFingerprint()).toBeUndefined();
  expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
});

it('never marks an uncertain grant as safe for another turn',async()=>{
  const f=fixture();f.grant.mockRejectedValueOnce(Error('Connection lost'));
  await expect(f.run()).rejects.toMatchObject({code:'transcription_unconfirmed'});
  expect(f.catalog.retryFingerprint()).toBeUndefined();expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});

it('provides the same authorized speech and atomic writer to a Content Creator card',async()=>{
  const {ScreenSession}=await import('../session');
  const {getScreenAssistantTools}=await import('../registry');
  const {parseSubmission}=await import('../contract');
  process.env.ENCRYPTION_KEY=randomBytes(32).toString('hex');
  const f=fixture(),node=randomUUID();
  const request=parseSubmission({site_id:siteId,request_id:randomUUID(),instance_node_id:node,instance_id:instanceId,
    message:'¿Me pones subtítulos como ayer y animaciones?',screen_context:{...f.input.context!.hint,screen_key:'contentCreator'}});
  const rpc=async(name:string,args:any)=>{
    if(name==='inspect_screen_turn')return {status:'running',instance_id:instanceId,node_id:node,fingerprint:request.fingerprint,receipt:f.saved.html?await f.rpc('canvas_operation',{}):null};
    if(name==='read_workspace_screen_scope')return {site_id:siteId,actor_id:actorId,role:'owner',location_restricted:false,blocked_screens:[],canvas_features:{editor:true,assistant:true,media:false,transcription:true}};
    if(name==='claim_screen_canvas_audio')return f.grant();
    if(name==='write_screen_canvas')return f.rpc('write_native_canvas',args);
    return f.rpc(name,args);
  };
  const session=new ScreenSession({actor:actorId,rpc,downloadVideo:f.downloadVideo,verify:async()=>{},visibleCanvases:async()=>true,assets:async()=>[]},request,instanceId);
  session.enableInteractiveSpeech(routing,f.input.signal);
  const [router]=await getScreenAssistantTools(session);
  const call=(name:string,args:any)=>router.execute({action:'call',name,args:JSON.stringify(args)});
  expect((await call('read_canvas',{canvas_id:id})).success).toBe(true);
  expect((await call('transcribe_canvas_video',{operation:'new',mode:'classic'})).success).toBe(true);
  const animation='<div class="cv-layer cv-text" data-layer-id="top" data-enter="fade" data-enter-ms="510">Note</div>';
  expect((await call('write_on_canvas',{canvas_id:id,expected_version:13,action:'apply_captions',changes:[{old_text:'</main>',new_text:animation+'</main>'}]})).success).toBe(true);
  expect(f.saved.html).toContain(animation);expect(parseCanvasDocument(f.saved.html).layers).toHaveLength(5);
  expect(f.grant).toHaveBeenCalledTimes(1);expect((await session.inspect()).receipt).toMatchObject({version:14});
});
