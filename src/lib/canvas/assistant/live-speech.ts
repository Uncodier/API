import { createHash } from 'node:crypto';
import { z } from 'zod';
import { toolCallKey } from '../../services/tool-invocation';
import type { ExecutionRoutingReference } from '../../services/ai/customer-routing';
import { prepareAssistantTranscription, TranscriptionPreflightError } from '../../services/ai/assistant-transcription';
import { isInsufficientCreditsError } from '../../services/billing/credit-exhaustion-message';
import { matchesLibraryVideo } from '../media/library-video-signature';
import { DecoderUnavailable, withCanvasLocalMedia } from '../media/local-decoder';
import { decodedPcm } from '../media/worker';
import { fail, ScreenError, uuid } from './contract';
import { audioCaptionCues, mapSpeech, type workspaceClip } from './timed-captions';
import type { ScreenStore } from './store';

const video=z.object({id:uuid,digest:z.string().regex(/^[a-f0-9]{64}$/),mime:z.enum(['video/mp4','video/webm']),
  bytes:z.number().int().positive().max(16777216),object_id:uuid,object_version:z.string().max(200).regex(/\S/)}).strict();
const grant=z.object({claimed:z.literal(true),operation_id:uuid}).strict();
type Owner={p_site_id:string;p_instance_id:string;p_action_id:string;p_owner:string}
  | {p_site_id:string;p_request_id:string;p_owner:string};
export type SpeechStep='clip'|'speech'|'captions'|'verified';
export type LiveOptions={routing:ExecutionRoutingReference;assertActive:()=>Promise<unknown>;step?:(step:SpeechStep)=>void};

export async function liveSpeech(store:ScreenStore,owner:Owner,target:{id:string;version:number},
  {clip,source}:ReturnType<typeof workspaceClip>,options:LiveOptions,authorize:()=>Promise<void>,signal:AbortSignal,
  mode:'transcript'|'classic'|'bold') {
  const site=owner.p_site_id;
  if(!store.downloadVideo)fail('transcription_unavailable');
  function preflightFailure(error:unknown):never {
    fail(error instanceof TranscriptionPreflightError?error.code:'transcription_unavailable');
  }
  const transcription=await prepareAssistantTranscription(site,mode!=='transcript',options.routing).catch(preflightFailure);
  async function lookup() {
    const rows=z.array(video).length(1).safeParse(await store.rpc('canvas_workspace_videos',{p_site_id:site,p_asset_ids:[source.id]}));
    if(!rows.success || rows.data[0].id!==source.id || rows.data[0].digest!==source.digest)fail('asset_unavailable');
    return rows.data[0];
  }
  const info=await lookup();
  async function checkAsset() {
    if(JSON.stringify(await lookup())!==JSON.stringify(info))fail('asset_unavailable');
    await options.assertActive();signal.throwIfAborted();
  }
  async function recheckSource() {await checkAsset();await transcription.checkRoute().catch(preflightFailure);}
  async function check() {await authorize();await recheckSource();}
  const key=`${site}/${source.id}/${source.digest}.${info.mime==='video/mp4'?'mp4':'webm'}`;
  const bytes=await store.downloadVideo(key,info.bytes,signal);
  if(bytes.length!==info.bytes || createHash('sha256').update(bytes).digest('hex')!==source.digest || !matchesLibraryVideo(bytes,info.mime))fail('asset_unavailable');
  await check();
  const audio=await withCanvasLocalMedia({bytes,expectedSha256:source.digest,mime:info.mime,speechOnly:true},async m=>{
    if(!m.has_video)fail('audio_decode_failed');
    if(!m.has_audio)fail('no_audio');
    const from=Math.max(clip.mediaOffsetMs,m.audio_start_ms??0);
    const to=Math.min(clip.mediaOffsetMs+clip.outMs-clip.inMs,m.audio_end_ms??m.duration_ms);
    if(to<=from)fail('clip_out_of_range');
    const wav=await m.audio(from,to);
    // WebM can report only the container duration, including codec padding.
    // Meter the actual mono 16 kHz samples, not a missing tail. A substantial
    // short read is still a decoding error, never permission to bill a partial clip.
    const pcm=decodedPcm(wav),duration=Math.ceil(pcm.length/32);
    if(duration>to-from || to-from-duration>50)fail('audio_decode_failed');
    if(pcm.every(b=>b===0))fail('no_audio');
    return {wav,pcm,duration,inMs:clip.inMs+from-clip.mediaOffsetMs};
  }).catch(e=>{
    if(e instanceof ScreenError)throw e;
    fail(e instanceof DecoderUnavailable?'decoder_unavailable':'audio_decode_failed');
  });
  options.step?.('clip');
  await check();
  let dispatch;
  // Legacy direct hosts without executor metadata share one conservative claim.
  const callKey=toolCallKey() ?? createHash('sha256').update('direct-canvas-audio:v1').digest('hex');
  try {
    dispatch=grant.safeParse(await store.rpc('p_request_id' in owner?'claim_screen_canvas_audio':'claim_native_canvas_audio',{...owner,p_canvas_id:target.id,p_version:target.version,
      p_source:info,p_duration_ms:audio.duration,p_call_key:callKey}));
  } catch(e) {if(e instanceof ScreenError)throw e;fail('transcription_unconfirmed');}
  if(!dispatch.success)fail('transcription_unconfirmed');
  try {
    await check();
    const result=await transcription.run({buffer:audio.wav,contentType:'audio/wav',signal,
      operationId:dispatch.data.operation_id},async()=>{await authorize();await checkAsset();});
    if(!result.text)fail('transcription_unconfirmed');
    await check();
    if(mode==='transcript') {
      const text=result.text.trim();
      if(!text || text.includes('\0') || Buffer.byteLength(text)>12000)fail('transcription_unconfirmed');
      return {mode,text,recheckSource} as const;
    }
    const timeline={...clip,inMs:audio.inMs};
    // A malformed segment response is not a plain Gear transcript. Reject it.
    const timing=result.segments===undefined?'estimated_audio':'provider_segments';
    const lines=timing==='estimated_audio'?audioCaptionCues(result.text,audio.pcm,timeline)
      :mapSpeech(result.segments,timeline,audio.duration);
    options.step?.('speech');
    const output={saved:false,layer_id:clip.id,timing,items:lines.map(({from,to,text})=>({timeline_from_ms:from,timeline_to_ms:to,text}))};
    return {mode,lines,output,recheckSource} as const;
  } catch(e) {
    if(isInsufficientCreditsError(e))fail('insufficient_credits');
    if(e instanceof ScreenError && e.code==='timing_unavailable')throw e;
    fail('transcription_unconfirmed');
  }
}