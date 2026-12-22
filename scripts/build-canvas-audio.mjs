// Vercel does not guarantee ffmpeg/ffprobe on PATH. Build only the existing
// Canvas speech decoder, never download or compile code inside a live request.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';

const version = '8.1.4';
const sha256 = 'ee4c6b542568921eb9bc2e9bdecb269df45223ed73e407bf8123dd0121aa5e9d';
const options = [
  '--disable-everything', '--disable-autodetect', '--disable-network', '--disable-doc',
  '--disable-debug', '--disable-x86asm', '--disable-ffplay', '--enable-protocol=file,pipe',
  '--enable-demuxer=mov,matroska,wav', '--enable-parser=aac,opus,vorbis,mpegaudio,flac,h264,hevc,vp8,vp9,av1',
  '--enable-decoder=aac,aac_latm,opus,vorbis,mp3,alac,flac,pcm_s16le,pcm_s24le,pcm_f32le',
  '--enable-encoder=pcm_s16le', '--enable-muxer=wav', '--enable-filter=aresample',
];

// A local, checksum-verified archive can be used to rehearse the build offline.
if (process.env.VERCEL === '1' || process.argv[2]) {
  const dir = mkdtempSync(join(tmpdir(), 'canvas-ffmpeg-'));
  const dest = resolve('build/canvas-audio');
  try {
    const archive = process.argv[2] ? resolve(process.argv[2]) : join(dir, 'ffmpeg.tar.gz');
    if (!process.argv[2]) execFileSync('curl', ['--fail', '--silent', '--show-error', '--retry', '2',
      '--max-time', '180', '-o', archive, `https://ffmpeg.org/releases/ffmpeg-${version}.tar.gz`]);
    if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== sha256) {
      throw Error('Unexpected FFmpeg source checksum');
    }
    execFileSync('tar', ['-xzf', archive, '-C', dir]);
    const cwd = join(dir, `ffmpeg-${version}`);
    execFileSync('./configure', options, { cwd, stdio: 'inherit' });
    execFileSync('make', ['-s', `-j${Math.min(4, availableParallelism())}`, 'ffmpeg', 'ffprobe'], { cwd, stdio: 'inherit' });
    mkdirSync(dest, { recursive: true });
    for (const program of ['ffmpeg', 'ffprobe']) {
      copyFileSync(join(cwd, program), join(dest, program));
      execFileSync(join(dest, program), ['-version']);
    }
    copyFileSync(join(cwd, 'COPYING.LGPLv2.1'), join(dest, 'COPYING.LGPLv2.1'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}