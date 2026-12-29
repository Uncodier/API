import { fail, ScreenError } from './contract';

const partBytes = 1024 * 1024;
const transient = new Set([408, 500, 502, 503, 504]);

// Only the read is resumable. liveSpeech still verifies the complete digest,
// media signature and current authorization before claiming any transcription.
export async function downloadVideoParts(size:number, signal:AbortSignal,
  read:(range:string, signal:AbortSignal)=>Promise<Response>) {
  if (!Number.isInteger(size) || size < 1 || size > 16 * partBytes) fail('asset_unavailable');
  const bytes = new Uint8Array(size);
  const deadline = AbortSignal.timeout(90_000);
  let offset = 0, retried = false;
  while (offset < size) {
    signal.throwIfAborted();
    if (deadline.aborted) fail('video_download_timeout');
    const part = AbortSignal.any([signal, deadline, AbortSignal.timeout(30_000)]);
    let end = Math.min(size, offset + partBytes) - 1;
    try {
      const response = await read(`bytes=${offset}-${end}`, part);
      if (response.status === 200 && !response.headers.has('content-range')) {
        // Some gateways ignore Range. Never append a full body to a prefix.
        offset = 0;
        end = size - 1;
      } else if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${offset}-${end}/${size}`) {
        await response.body?.cancel().catch(()=>{});
        if (transient.has(response.status)) throw Error('Temporary storage failure');
        fail('asset_unavailable');
      }
      if (!response.body) fail('asset_unavailable');
      const reader = response.body.getReader();
      try {
        for (;;) {
          const {done,value} = await reader.read();
          if (done) break;
          if (offset + value.length > end + 1) {
            await reader.cancel().catch(()=>{});
            fail('asset_unavailable');
          }
          bytes.set(value,offset);
          offset += value.length;
        }
      } finally { reader.releaseLock(); }
      part.throwIfAborted();
      if (offset !== end + 1) throw Error('Short video read');
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ScreenError) throw error;
      // One extra GET per video, not per part. An error after the last byte
      // is not a clean EOF and must not silently count as a completed read.
      if (deadline.aborted || retried || offset === size) {
        fail(part.aborted ? 'video_download_timeout' : 'video_download_failed');
      }
      retried = true;
    }
  }
  return bytes;
}