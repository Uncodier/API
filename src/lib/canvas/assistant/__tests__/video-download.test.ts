import { randomBytes, randomUUID } from 'node:crypto';
import { delegatedStore } from '../store';
import { downloadVideoParts } from '../video-download';
import { stopAfterResourceFailure } from '../../../tools/resource-errors';

const env = process.env;
const signal = new AbortController().signal;
const chunk = 1024 * 1024;
const partial = (body:Uint8Array, range:string) => new Response(new Uint8Array(body),{
  status:206, headers:{'Content-Range':`bytes ${range}`},
});
afterEach(()=>{process.env=env;jest.restoreAllMocks();jest.useRealTimers();});

it('allows a slow HTTP 200 body beyond 6s on the private video GET only',async()=>{
  jest.useFakeTimers();
  jest.spyOn(AbortSignal,'timeout').mockImplementation(ms=>{
    const timer=new AbortController();
    setTimeout(()=>timer.abort(),ms);
    return timer.signal;
  });
  const actor=randomUUID(), origin='https://db.example.test';
  const nonce=()=>randomBytes(32).toString('base64url');
  const token=[nonce(),Buffer.from(JSON.stringify({role:'authenticated',sub:actor})).toString('base64url'),nonce()].join('.');
  const key=`sb_publishable_${nonce()}`;
  const path=`${randomUUID()}/${randomUUID()}/${randomBytes(32).toString('hex')}.mp4`;
  process.env={...env,NEXT_PUBLIC_SUPABASE_URL:origin,NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:key};
  let authSignal:AbortSignal|undefined;
  const requests:RequestInit[]=[];
  const body=randomBytes(2067656);
  jest.spyOn(globalThis,'fetch').mockImplementation(async (target,init)=>{
    if(String(target)===`${origin}/auth/v1/user`){
      authSignal=init?.signal??undefined;
      return Response.json({id:actor,role:'authenticated',is_anonymous:false});
    }
    if(String(target)!==`${origin}/storage/v1/object/canvas-sources/${path}`) throw Error('Unexpected destination');
    requests.push(init!);
    await new Promise(resolve=>setTimeout(resolve,5844));
    return new Response(new ReadableStream({start(controller){
      controller.enqueue(body.subarray(0,1024));
      setTimeout(()=>{controller.enqueue(body.subarray(1024));controller.close();},290);
    }}));
  });
  const store=await delegatedStore(new Request('https://api.example.test',{headers:{Authorization:`Bearer ${token}`}}));
  const result=store.downloadVideo!(path,body.length,signal);
  await jest.advanceTimersByTimeAsync(6134);
  expect(Buffer.from(await result).equals(body)).toBe(true);
  expect(authSignal?.aborted).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({method:'GET',cache:'no-store',redirect:'error'});
  expect(requests[0].signal?.aborted).toBe(false);
  const headers=new Headers(requests[0].headers);
  expect(headers.get('authorization')===`Bearer ${token}` && headers.get('apikey')===key).toBe(true);
  expect(headers.get('range')).toBe(`bytes=0-${chunk-1}`);
});

it('resumes at the first unread byte after a stream error in a later range',async()=>{
  const data=randomBytes(chunk+4096);
  const read=jest.fn().mockResolvedValueOnce(partial(data.subarray(0,chunk),`0-${chunk-1}/${data.length}`))
    .mockResolvedValueOnce(new Response(new ReadableStream({
      start(c){c.enqueue(data.subarray(chunk,chunk+128));},pull(c){c.error(TypeError('disconnected'));},
    }),{status:206,headers:{'Content-Range':`bytes ${chunk}-${data.length-1}/${data.length}`}}))
    .mockResolvedValueOnce(partial(data.subarray(chunk+128),`${chunk+128}-${data.length-1}/${data.length}`));
  expect(Buffer.from(await downloadVideoParts(data.length,signal,read)).equals(data)).toBe(true);
  expect(read.mock.calls.map(([r])=>r)).toEqual([`bytes=0-${chunk-1}`,`bytes=${chunk}-${data.length-1}`,`bytes=${chunk+128}-${data.length-1}`]);
});

it('replaces a truncated prefix if the server ignores the resume range',async()=>{
  const read=jest.fn().mockResolvedValueOnce(new Response('ab')).mockResolvedValueOnce(new Response('xyz'));
  expect(Buffer.from(await downloadVideoParts(3,signal,read)).toString()).toBe('xyz');
  expect(read.mock.calls.map(([r])=>r)).toEqual(['bytes=0-2','bytes=2-2']);
});

it.each([new Response(null,{status:403}),new Response('overflow'),partial(randomBytes(3),'1-3/4'),
  partial(randomBytes(3),'0-2/4')])('rejects denials, overflow and mismatched ranges without retry',async response=>{
  const read=jest.fn().mockResolvedValue(response);
  await expect(downloadVideoParts(3,signal,read)).rejects.toMatchObject({code:'asset_unavailable'});
  expect(read).toHaveBeenCalledTimes(1);
});

it('bounds retries across the whole file and reports an interrupted download',async()=>{
  const read=jest.fn().mockResolvedValueOnce(new Response(null,{status:503})).mockResolvedValueOnce(new Response('ab'));
  await expect(downloadVideoParts(3,signal,read)).rejects.toMatchObject({code:'video_download_failed'});
  expect(read).toHaveBeenCalledTimes(2);
});

it('stops on cancellation instead of resuming',async()=>{
  const stop=new AbortController();
  const read=jest.fn(async (_range:string,part:AbortSignal)=>{
    stop.abort();part.throwIfAborted();return new Response('abc');
  });
  await expect(downloadVideoParts(3,stop.signal,read)).rejects.toMatchObject({name:'AbortError'});
  expect(read).toHaveBeenCalledTimes(1);
});

it('gives each attempt 30s and surfaces the timeout before any speech operation',async()=>{
  const timers:AbortController[]=[];
  jest.spyOn(AbortSignal,'timeout').mockImplementation(ms=>{
    const timer=new AbortController();if(ms===30_000)timers.push(timer);return timer.signal;
  });
  const read=jest.fn(async (_range:string,part:AbortSignal)=>{
    timers.at(-1)?.abort();part.throwIfAborted();return new Response('abc');
  });
  await expect(downloadVideoParts(3,signal,read)).rejects.toMatchObject({code:'video_download_timeout',message:expect.stringContaining('No audio was sent')});
  expect(timers).toHaveLength(2);
  expect(stopAfterResourceFailure('video_download_timeout')).toBe(false);
});