import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MAX_AUDIO_BYTES, MAX_DURATION_SECONDS, MAX_FRAME_DATA_BYTES, MAX_INTERVAL_SECONDS, midpointFrameTimestamps } from '../../services/video-analysis/media-extraction';

const MAX_INPUT = 100 * 1024 * 1024;
const formats = 'mov,matroska,webm,mpeg,mpegts,mp3,wav,ogg,flac,aac';
type Frame = { at_ms: number; width: number; height: number; jpeg: Buffer };
export type CanvasDecodedMedia = {
  duration_ms: number; has_audio: boolean; has_video: boolean;
  audio_start_ms?: number; audio_end_ms?: number;
  frames: () => Promise<Frame[]>; audio: (from_ms: number, to_ms: number) => Promise<Buffer>;
};

export class DecoderUnavailable extends Error {}

function binary(probe: boolean, args: string[], maxBuffer: number, timeout = 60_000, speech = false): Promise<Buffer> {
  const name=probe?'ffprobe':'ffmpeg';
  const override=probe?process.env.FFPROBE_PATH:process.env.FFMPEG_PATH;
  const program=override || (speech && process.env.VERCEL==='1' ? join(process.cwd(),'build/canvas-audio',name) : name);
  return new Promise((resolve,reject) => execFile(program, args, { encoding: 'buffer', shell: false, windowsHide: true,
    env:{PATH:process.env.PATH,NODE_ENV:process.env.NODE_ENV,LANG:'C',LC_ALL:'C'}, maxBuffer, timeout, killSignal: 'SIGKILL' }, (error,out) => {
    if (error && ['ENOENT','EACCES','ENOEXEC'].includes(String(error.code))) reject(new DecoderUnavailable());
    else if (error) reject(new Error('Canvas media decoding is unavailable or exceeds processing limits.'));
    else resolve(out);
  }));
}

function jpegSize(bytes: Buffer) {
  if (bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) throw Error('Frame unavailable.');
  for (let i=2; i+8<bytes.length;) {
    if (bytes[i++] !== 255) break;
    const marker=bytes[i++],len=bytes.readUInt16BE(i);
    if (len<2 || len>bytes.length-i || marker===218) break;
    if ([192,193,194].includes(marker)) {
      const height=bytes.readUInt16BE(i+3),width=bytes.readUInt16BE(i+5);
      if (width>=1 && height>=1 && width<=768 && height<=768) return {width,height};
      break;
    }
    i+=len;
  }
  throw Error('Invalid sampled frame dimensions.');
}

export async function withCanvasLocalMedia<T>(input: { bytes: Uint8Array; expectedSha256: string; mime: string; speechOnly?:boolean },
  handle: (media: CanvasDecodedMedia) => Promise<T>): Promise<T> {
  if (!input.bytes.length || input.bytes.length>MAX_INPUT || !/^(?:video|audio)\/[a-z0-9.+-]+$/.test(input.mime) ||
    createHash('sha256').update(input.bytes).digest('hex') !== input.expectedSha256) throw Error('Invalid Canvas source pin.');
  const dir=await mkdtemp(join(tmpdir(),'canvas-media-'));
  try {
    const file=join(dir,'source'); await writeFile(file,input.bytes,{flag:'wx',mode:0o600});
    // No authored URL/path/shell argument. Exclude playlists, referenced media and network protocols.
    const local=['-protocol_whitelist','file,pipe','-format_whitelist',formats];
    const args=['-v','error','-nostdin','-max_alloc','67108864','-threads','1',...local];
    const metadata: {format?:{duration?:string;start_time?:string};streams?:{start_time?:string;duration?:string;index?:number;codec_type?:string;width?:number;height?:number;disposition?:{attached_pic?:number}}[]} =
      JSON.parse((await binary(true,['-v','error',...local,'-show_entries','format=duration,start_time:stream=index,codec_type,width,height,start_time,duration:stream_disposition=attached_pic', '-of','json',file],256*1024,60_000,input.speechOnly)).toString());
    if (!Array.isArray(metadata.streams) || metadata.streams.length>64) throw Error('Invalid media stream count.');
    const rawDuration=Number(metadata.format?.duration);
    if (!Number.isFinite(rawDuration) || rawDuration<=0 || rawDuration>MAX_DURATION_SECONDS) throw Error('Video or audio duration exceeds Canvas limits.');
    const duration_ms=Math.max(1,Math.round(rawDuration*1000));
    const video=metadata.streams.find(s=>s.codec_type==='video' && !s.disposition?.attached_pic);
    const audioStream=metadata.streams.find(s=>s.codec_type==='audio');
    const has_audio=!!audioStream;
    // Stream timestamps and seeks use the container origin. Round inward so
    // captions and charges never cover a leading gap or silent video tail.
    const offset=(Number(audioStream?.start_time??0)-Number(metadata.format?.start_time??0))*1000;
    const audioStart=Math.max(0,Math.ceil(offset));
    const audioEnd=audioStream?.duration===undefined?duration_ms:
      Math.min(duration_ms,Math.floor(offset+Number(audioStream.duration)*1000));
    if(input.speechOnly && has_audio && (!Number.isFinite(audioStart)||!Number.isFinite(audioEnd)))throw Error('Invalid audio timing.');
    if ((!video && !has_audio) || (video && (!Number.isInteger(video.width)||!Number.isInteger(video.height)||!video.width||!video.height||video.width>8192||video.height>8192||video.width*video.height>40_000_000))) throw Error('Unsupported media streams.');
    return await handle({duration_ms,has_audio,has_video:!!video,
      ...(input.speechOnly && {audio_start_ms:audioStart,audio_end_ms:audioEnd}),
      async frames() {
        if (!video || input.speechOnly) return [];
        const frames:Frame[]=[];let remaining=MAX_FRAME_DATA_BYTES;
        const deadline=Date.now()+180_000, count=Math.max(1,Math.min(8,Math.ceil(rawDuration)));
        for(const t of midpointFrameTimestamps({start_seconds:0,end_seconds:rawDuration},count)) {
          const budget=deadline-Date.now();if(budget<=0 || remaining<128)throw Error('Frame budget exhausted.');
          // Keep default autorotation, then measure the actual oriented JPEG (not encoded input dimensions).
          const jpeg=await binary(false,[...args,'-ss',String(t),'-i',file,'-map','0:V:0','-an','-sn','-dn','-frames:v','1','-vf',"scale=w='min(iw,768)':h='min(ih,768)':force_original_aspect_ratio=decrease,setsar=1",'-threads','1','-c:v','mjpeg','-q:v','4','-f','image2pipe','pipe:1'],remaining,Math.min(60_000,budget));
          frames.push({at_ms:Math.min(duration_ms-1,Math.round(t*1000)),...jpegSize(jpeg),jpeg});remaining-=jpeg.length;
        }
        return frames;
      },
      async audio(from,to) {
        const invalidStream=input.speechOnly ? from<audioStart || to>audioEnd : offset!==0;
        if (!has_audio || invalidStream || !Number.isInteger(from)||!Number.isInteger(to)||from<0||to<=from||to>duration_ms||to-from>MAX_INTERVAL_SECONDS*1000) throw Error('Invalid source audio interval.');
        const sync=input.speechOnly?['-af','aresample=16000:async=1:first_pts=0']:[];
        const wav=await binary(false,[...args,'-ss',String(from/1000),'-i',file,'-t',String((to-from)/1000),'-map','0:a:0','-vn','-sn','-dn',...sync,'-ac','1','-ar','16000','-threads','1','-c:a','pcm_s16le','-f','wav','pipe:1'],MAX_AUDIO_BYTES,60_000,input.speechOnly);
        if(wav.length<=44||wav.toString('ascii',0,4)!=='RIFF'||wav.toString('ascii',8,12)!=='WAVE')throw Error('Audio extraction failed.');
        return wav;
      },
    });
  } finally {await rm(dir,{recursive:true,force:true});}
}