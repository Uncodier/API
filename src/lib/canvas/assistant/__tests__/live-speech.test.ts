import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { nativeCanvasCatalog } from '../native';
import { parseAskCanvasHint } from '../ask-hint';
import { mapSpeech, workspaceClip } from '../timed-captions';
import { parseCanvasDocument } from '../../source-index';
import { transcribeAudioBuffer } from '../../../services/ai/transcribeAudio';
import { resolveExecutionRouting } from '../../../services/ai/customer-routing';

jest.mock('../../../services/ai/transcribeAudio',()=>({transcribeAudioBuffer:jest.fn()}));
jest.mock('../../../services/ai/customer-routing',()=>({resolveExecutionRouting:jest.fn()}));
const env=process.env,hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const [siteId,actorId,instanceId,actionId,id,asset]=Array.from({length:6},()=>randomUUID());
const routing={siteId,payer:'platform' as const}, model='timed-test';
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
  jest.resetAllMocks();jest.mocked(resolveExecutionRouting).mockResolvedValue(routing);
  jest.mocked(transcribeAudioBuffer).mockResolvedValue({success:true,model,text:'sample',segments});
});
afterEach(()=>{process.env=env;});

function fixture(mode:'bold'|'classic'|'transcript'|null='bold') {
  const info={id:asset,digest:hash(bytes),bytes:bytes.length,mime:'video/mp4',object_id:randomUUID(),object_version:'1'};
  const html=`<main class="cv-stage" data-cv-runtime="1" data-duration-ms="54000" data-width="1080" data-height="1920"><div class="cv-layer cv-video" data-layer-id="take" data-in="1000" data-out="3500" data-media-offset-ms="300" data-workspace-video="${asset}:${info.digest}"></div><div class="cv-layer cv-text" data-layer-id="title">Title</div></main>`;
  const context=parseAskCanvasHint({canvas_id:id,version:13,selection:[],read_only:false,...(mode && {speech:{layer:'take',mode}})});
  const receipt={canvas_id:id,version:14,changed:true,saved:true,editor_path:`/canvas/${id}?version=14`};
  const saved={html:''},state={site_id:siteId,actor_id:actorId,instance_id:instanceId,action_id:actionId,assets:true,media:true,transcription:undefined as boolean|undefined};
  const grant=jest.fn(async()=>({dispatch:true,operation_id:randomUUID()}));
  const downloadVideo=jest.fn(async()=>bytes);
  const rpc=jest.fn(async(name:string,args:Record<string,any>)=>{
    if(name==='inspect_native_canvas')return state;
    if(name==='canvas_collection')return {permissions:{update:true,insert:true}};
    if(name==='canvas_snapshot'){
      const body=args.p_version===14?saved.html:html;
      return {canvas_id:id,version:args.p_version,head_version:saved.html?14:13,html:body,sha256:hash(body),bytes:Buffer.byteLength(body),runtime_version:'1',duration_ms:54000,archived_at:null,permissions:{update:true}};
    }
    if(name==='canvas_workspace_videos')return [info];
    if(name==='begin_native_canvas_speech')return grant();
    if(name==='write_native_canvas'){saved.html=args.p_command.html;return receipt;}
    if(name==='canvas_operation')return receipt;
    throw Error('Unexpected RPC');
  });
  const catalog=nativeCanvasCatalog({actor:actorId,rpc,downloadVideo,verify:async()=>{},visibleCanvases:async()=>true,assets:async()=>[]},
    {siteId,instanceId,actorId,actionId,ownerProof:randomBytes(32).toString('hex'),context},new AbortController().signal);
  const step=jest.fn();
  return {grant,downloadVideo,html,saved,info,state,step,rpc,run:()=>catalog.transcribe({routing,assertActive:async()=>{},step})};
}
it('decodes the actual trimmed clip and verifies the new timed revision without replacing unrelated layers',async()=>{
  const f=fixture();expect(await f.run()).toMatchObject({receipt:{version:14},text:''});
  expect(f.grant).toHaveBeenCalledTimes(1);expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);
  expect(jest.mocked(transcribeAudioBuffer).mock.calls[0][0]).toMatchObject({timedSegments:true,contentType:'audio/wav'});
  expect(f.saved.html.startsWith(f.html.slice(0,-7))).toBe(true);
  expect(f.saved.html).not.toContain('<script>');
  expect(parseCanvasDocument(f.saved.html).layers.slice(2)).toMatchObject([{text:segments[0].text,inMs:1500,outMs:2200},{text:segments[1].text,inMs:2500,outMs:3000}]);
  expect(f.step.mock.calls.flat()).toEqual(['clip','speech','captions','verified']);
  await expect(f.run()).rejects.toThrow();expect(f.grant).toHaveBeenCalledTimes(1);
});
it('uses the same plain text response as Gear for private transcripts without editing',async()=>{
  jest.mocked(transcribeAudioBuffer).mockResolvedValue({success:true,model,text:'Hello from Gear'});
  const f=fixture('transcript');expect(await f.run()).toEqual({text:'Hello from Gear',receipt:undefined});expect(f.saved.html).toBe('');
  expect(jest.mocked(transcribeAudioBuffer).mock.calls[0][0].timedSegments).toBe(false);
});
it('saves captions with interactive speech alone, without enabling background media',async()=>{
  const f=fixture('classic');f.state.media=false;f.state.transcription=true;
  expect(await f.run()).toMatchObject({receipt:{version:14}});
  expect(f.grant).toHaveBeenCalledTimes(1);
  expect(f.rpc.mock.calls.find(([name])=>name==='begin_native_canvas_speech')?.[1].p_model).toBe(model);
  expect(jest.mocked(transcribeAudioBuffer).mock.calls[0][1]?.AZURE_OPENAI_TRANSCRIPTION_DEPLOYMENT).toBe(model);
});
it('respects an explicit speech denial and blocked Assets before downloading',async()=>{
  const denied=fixture(),blocked=fixture();
  denied.state.transcription=false;blocked.state.transcription=true;blocked.state.assets=false;
  for(const f of [denied,blocked]){
    await expect(f.run()).rejects.toMatchObject({code:'transcription_disabled'});
    expect(f.downloadVideo).not.toHaveBeenCalled();expect(f.grant).not.toHaveBeenCalled();
  }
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
it('refuses missing approval, changed bytes, disabled media and changed payers before charging',async()=>{
  const denied=fixture(null),changed=fixture(),off=fixture(),customer=fixture();
  off.state.media=false;changed.downloadVideo.mockResolvedValueOnce(Buffer.alloc(bytes.length));
  jest.mocked(resolveExecutionRouting).mockResolvedValue({...routing,payer:'customer',connectionId:randomUUID(),credentialVersion:1,policyVersion:1});
  for(const f of [denied,changed,off,customer]){await expect(f.run()).rejects.toThrow();expect(f.grant).not.toHaveBeenCalled();}
  expect(transcribeAudioBuffer).not.toHaveBeenCalled();
});
it('does not invent timestamps, retry a provider, or save when timing is missing',async()=>{
  const f=fixture();jest.mocked(transcribeAudioBuffer).mockResolvedValue({success:true,model,text:'No timing'});
  await expect(f.run()).rejects.toMatchObject({code:'timing_unavailable'});
  expect(transcribeAudioBuffer).toHaveBeenCalledTimes(1);expect(f.saved.html).toBe('');
  const {clip}=workspaceClip(f.html,'take',[]);
  for(const raw of [[...segments].reverse(),[{start:0,end:10,text:'outside'}],[]])expect(()=>mapSpeech(raw,clip,2500)).toThrow();
  expect(()=>workspaceClip(f.html,'take',['title'])).toThrow();
});