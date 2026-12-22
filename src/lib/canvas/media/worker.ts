import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {SupabaseClient} from '@supabase/supabase-js';
import {withCanvasLocalMedia} from './local-decoder';

const uuid=z.string().uuid(),model=z.string().regex(/^[A-Za-z0-9._/-]{1,128}$/);
export const profile=z.discriminatedUnion('payer',[
  z.object({payer:z.literal('none')}).strict(), z.object({payer:z.literal('platform'),model}).strict(),
  z.object({payer:z.literal('customer'),model,connectionId:uuid,policyVersion:z.number().int().positive(),credentialVersion:z.number().int().positive()}).strict(),
]);
const claim=z.object({id:uuid,lease:uuid,site_id:uuid,asset_id:uuid,key:z.string().max(160),mime:z.string().regex(/^(audio|video)\/[a-z0-9.+-]+$/),
  digest:z.string().regex(/^[a-f0-9]{64}$/),bytes:z.number().int().min(1).max(104857600),profile,next_ms:z.number().int().min(0).max(7200000),probed:z.boolean()});
type Job=z.infer<typeof claim>;
export type PrepareSpeech=(site:string,policy:z.infer<typeof profile>)=>Promise<((bytes:Buffer,op:string)=>Promise<string>)|null>;
async function source(db:SupabaseClient,j:Job){
  if(!new RegExp(`^${j.site_id}/${j.asset_id}/${j.digest}\\.[a-z0-9]{1,8}$`).test(j.key))throw Error('Invalid source key.');
  const opts={cache:'no-store',redirect:'error',signal:AbortSignal.timeout(30000)} satisfies RequestInit;
  const {data,error}=await db.storage.from('canvas-sources').download(j.key,{},opts).asStream();
  if(error||!data)throw Error('Source unavailable.');
  const reader=data.getReader(),bytes=Buffer.allocUnsafe(j.bytes);let n=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;if(n+value.byteLength>j.bytes){await reader.cancel();throw Error('Source exceeds pin.')}bytes.set(value,n);n+=value.length;}}
  finally{reader.releaseLock()}
  if(n!==j.bytes||createHash('sha256').update(bytes).digest('hex')!==j.digest)throw Error('Source changed.');return bytes;
}
/** Only exact PCM digital silence counts. Empty text, low volume, decoding
 * defects and a provider rejection are NOT evidence of silence. */
export function decodedPcm(wav:Buffer){
  if(wav.toString('ascii',0,4)!=='RIFF'||wav.toString('ascii',8,12)!=='WAVE')throw Error('Invalid PCM.');
  let typed=false;
  for(let i=12;i+8<=wav.length;){const tag=wav.toString('ascii',i,i+4),n=wav.readUInt32LE(i+4),a=i+8;
    if(tag==='fmt '&&n>=16&&a+n<=wav.length)typed=wav.readUInt16LE(a)===1&&wav.readUInt16LE(a+2)===1&&wav.readUInt32LE(a+4)===16000&&wav.readUInt32LE(a+8)===32000&&wav.readUInt16LE(a+12)===2&&wav.readUInt16LE(a+14)===16;
    if(tag==='data'){
      const len=wav.length-a;
      if(!typed||(n!==len&&n!==0xffffffff)||len%2!==0||len===0)throw Error('Unproven audio coverage.');
      return wav.subarray(a);
    }
    i=a+n+(n%2);
  }throw Error('Missing PCM data.');
}
export function silentWindow(wav:Buffer,duration:number){
  const pcm=decodedPcm(wav);
  if(pcm.length!==duration*32)throw Error('Unproven audio coverage.');
  return pcm.every(b=>b===0);
}
export function topicKeywords(text:string){
  const stop=new Set('that this with they have from your about these those would should could just more there their then than when what into were been because'.split(' '));
  const words=new Map<string,number>();for(const m of text.matchAll(/\p{L}[\p{L}\p{M}’-]{3,31}/gu)){const w=m[0].toLowerCase();if(!stop.has(w))words.set(w,(words.get(w)??0)+1)}
  return [...words].sort((a,b)=>b[1]-a[1]).slice(0,4).map(([w])=>w).join(' · ')||null;
}
/** One claimed source, at most one provider POST. An expired dispatch marker
 * is never retried. SQL owns both the stable operation ID and atomic debit. */
export async function processCanvasMedia(db:SupabaseClient,prepare:PrepareSpeech,decode=withCanvasLocalMedia){
  const rpc=async(name:string,args={})=>{const {data,error}=await db.rpc(name,args);if(error){if(error.code==='CV003')throw new PriorUnknown();throw Error('Worker storage unavailable.');}return data};
  const raw=await rpc('canvas_media_claim');if(raw===null)return 'idle';const j=claim.parse(raw),lease={p_id:j.id,p_lease:j.lease};
  let reason='source_unavailable';
  try{
    const bytes=await source(db,j);await decode({bytes,expectedSha256:j.digest,mime:j.mime},async m=>{
      if(!j.probed){let frames:Awaited<ReturnType<typeof m.frames>>=[],ok=true;
        try{frames=await m.frames();if(frames.some(f=>f.jpeg.length>1048576))throw Error()}catch{ok=false;frames=[]}
        if(await rpc('canvas_media_probe',{...lease,p_duration:m.duration_ms,p_audio:m.has_audio,p_video:m.has_video,p_frames_ok:ok,
          p_frames:frames.map(f=>({...f,jpeg:f.jpeg.toString('base64')}))})!==true)throw Error('Probe not confirmed.');
      }
      if(!m.has_audio)return;
      const from=j.next_ms,to=Math.min(m.duration_ms,from+30000),wav=await m.audio(from,to),silent=silentWindow(wav,to-from);
      let send:Awaited<ReturnType<PrepareSpeech>>=null;
      if(!silent){reason=j.profile.payer==='none'?'policy_disabled':'provider_unavailable';send=await prepare(j.site_id,j.profile);if(!send)throw Error('No approved route.');}
      const grant=await rpc('canvas_media_begin_window',{...lease,p_from:from,p_to:to,p_silent:silent});
      if(grant?.dispatch===false)return;if(!send||grant?.dispatch!==true)throw Error('No confirmed permission.');
      const op=uuid.parse(grant.operation_id);reason='unknown_outcome';const text=await send(wav,op);
      if(!text.trim()||[...text].length>12000||text.includes('\0'))throw Error('Invalid provider result.');
      if(await rpc('canvas_media_complete',{...lease,p_operation:op,p_text:text,p_topic:topicKeywords(text)})!==true)throw Error('Completion unconfirmed.');
    });return 'processed';
  }catch(e){await rpc('canvas_media_halt',{...lease,p_reason:e instanceof PriorUnknown?'unknown_outcome':reason});return 'halted';}
}
class PriorUnknown extends Error {}
