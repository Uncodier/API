import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { withCanvasLocalMedia } from '../../../canvas/media/local-decoder';

const ffmpeg=process.env.FFMPEG_PATH || 'ffmpeg';
const real=spawnSync(ffmpeg,['-version']).status===0 && spawnSync(process.env.FFPROBE_PATH || 'ffprobe',['-version']).status===0;
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

test('rejects a mismatched immutable digest before opening the decoder',async()=>{
  const consume=jest.fn();await expect(withCanvasLocalMedia({bytes:Buffer.from('untrusted'),mime:'video/mp4',expectedSha256:hash(Buffer.from('different'))},consume)).rejects.toThrow('Invalid Canvas source pin');
  expect(consume).not.toHaveBeenCalled();
});

(real?describe:describe.skip)('Canvas FFmpeg worker against synthetic local sources',()=>{
  test('audio-only evidence has a bounded mono WAV and no frames, not album art',async()=>{
    // PCM header is generated here so source duration is seekable (stdout WAV muxers use an unknown length).
    const bytes=Buffer.alloc(44+32000);bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);
    bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(16000,24);
    bytes.writeUInt32LE(32000,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(32000,40);
    await withCanvasLocalMedia({bytes,mime:'audio/wav',expectedSha256:hash(bytes)},async media=>{
      expect(media).toMatchObject({has_audio:true,has_video:false,duration_ms:1000});expect(await media.frames()).toEqual([]);
      const wav=await media.audio(125,625);expect(wav.length).toBeGreaterThan(16000);expect(wav.toString('ascii',8,12)).toBe('WAVE');
      await expect(media.audio(1001,1400)).rejects.toThrow();
    });
  });
  test('real silent video produces timestamped JPEG pixels but no transcript input',async()=>{
    const bytes=execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-nostdin','-f','lavfi','-i','color=c=blue:s=64x48:r=10:d=2','-an','-c:v','mpeg4','-threads','1','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
    await withCanvasLocalMedia({bytes,mime:'video/mp4',expectedSha256:hash(bytes)},async media=>{
      expect(media).toMatchObject({has_video:true,has_audio:false});const samples=await media.frames();expect(samples.length).toBe(2);
      expect(samples.map(s=>s.at_ms)).toEqual([500,1500]);for(const s of samples){expect(s).toMatchObject({width:64,height:48});expect(s.jpeg.length).toBeGreaterThan(100);}
      await expect(media.audio(0,250)).rejects.toThrow();
    });
  });
});