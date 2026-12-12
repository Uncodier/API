import {createHash,randomUUID} from 'node:crypto';
import type {SupabaseClient} from '@supabase/supabase-js';
import {processCanvasMedia,silentWindow} from '../worker';
import type {CanvasDecodedMedia} from '../local-decoder';
const site=randomUUID(),asset=randomUUID(),op=randomUUID();
const bytes=Buffer.from('offline decoder input'),digest=createHash('sha256').update(bytes).digest('hex');
const job={id:randomUUID(),lease:randomUUID(),site_id:site,asset_id:asset,key:`${site}/${asset}/${digest}.mp4`,mime:'video/mp4',digest,bytes:bytes.length,profile:{payer:'platform',model:'test'},probed:false,next_ms:0};
function wav(ms=1000,signal=true){
  const b=Buffer.alloc(44+ms*32);b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);
  b.writeUInt16LE(1,22);b.writeUInt32LE(16000,24);b.writeUInt32LE(32000,28);b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(0xffffffff,40);
  if(signal)b.writeInt16LE(1,44);return b;
}
function run(options:{raw?:Partial<typeof job>;source?:Buffer;audio?:Buffer;hasAudio?:boolean;grant?:unknown;throwOnSend?:boolean;denyRoute?:boolean}={}) {
  const rpc=jest.fn(async(name:string,_args:Record<string,unknown>={})=>({data:name==='canvas_media_claim'?{...job,...options.raw}:name==='canvas_media_begin_window'?options.grant??{dispatch:true,operation_id:op}:true}));
  const asStream=jest.fn(async()=>({data:new ReadableStream({start(c){c.enqueue(options.source??bytes);c.close()}})}));
  const from=jest.fn(()=>({download:()=>({asStream})})),db={rpc,storage:{from}} as unknown as SupabaseClient;
  const send=jest.fn(async(_audio:Buffer,_id:string)=>{if(options.throwOnSend)throw Error();return 'Instrument tuning. Instruments need tuning.';});
  const prepare=jest.fn(async()=>options.denyRoute?null:send);
  const m={duration_ms:1000,has_audio:options.hasAudio??true,has_video:true,frames:jest.fn(async()=>[]),audio:jest.fn(async()=>options.audio??wav())};
  const decode=async<T>(_input:unknown,consume:(m:CanvasDecodedMedia)=>Promise<T>)=>consume(m);
  return {work:processCanvasMedia(db,prepare,decode),rpc,from,send,prepare,m};
}
const calls=(rpc:ReturnType<typeof run>['rpc'])=>rpc.mock.calls.map(([n])=>n);
it('makes one dispatch only after a confirmed durable grant, including the stable operation ID on completion',async()=>{
  const {work,rpc,from,send}=run();expect(await work).toBe('processed');expect(from).toHaveBeenCalledWith('canvas-sources');
  expect(calls(rpc)).toEqual(['canvas_media_claim','canvas_media_probe','canvas_media_begin_window','canvas_media_complete']);
  expect(send).toHaveBeenCalledTimes(1);expect(send).toHaveBeenCalledWith(expect.any(Buffer),op);
  expect(send.mock.invocationCallOrder[0]).toBeGreaterThan(rpc.mock.invocationCallOrder[2]);expect(rpc).toHaveBeenLastCalledWith('canvas_media_complete',expect.objectContaining({p_operation:op,p_text:expect.any(String),p_topic:expect.stringContaining('tuning')}));
});
it('never bills or labels a missing or truncated PCM window as speech or silence',async()=>{
  for(const audio of [wav(250),Buffer.from('WAVE'),wav().subarray(0,46)]){
    expect(()=>silentWindow(audio,1000)).toThrow();const {work,rpc,prepare}=run({audio});expect(await work).toBe('halted');
    expect(calls(rpc)).not.toContain('canvas_media_begin_window');expect(prepare).not.toHaveBeenCalled();
  }
  const silent=run({audio:wav(1000,false),grant:{dispatch:false}});expect(await silent.work).toBe('processed');expect(silent.prepare).not.toHaveBeenCalled();
  expect(silent.rpc).toHaveBeenLastCalledWith('canvas_media_begin_window',expect.objectContaining({p_silent:true}));
  const noAudio=run({hasAudio:false});expect(await noAudio.work).toBe('processed');expect(noAudio.m.audio).not.toHaveBeenCalled();expect(noAudio.prepare).not.toHaveBeenCalled();
});
it('rejects unpinned bytes and untrusted storage paths before decoding/route lookup',async()=>{
  for(const options of [{source:Buffer.from('invalid')},{raw:{key:'https://example.invalid/source'}},{source:Buffer.alloc(job.bytes+1)}]){
    const r=run(options);expect(await r.work).toBe('halted');expect(r.prepare).not.toHaveBeenCalled();expect(r.m.frames).not.toHaveBeenCalled();
    expect(calls(r.rpc)).toEqual(['canvas_media_claim','canvas_media_halt']);if('raw' in options)expect(r.from).not.toHaveBeenCalled();
  }
});
it('rejects disabled, malformed or repeated grants and does not retry unknown provider responses',async()=>{
  for(const grant of [{dispatch:false},{dispatch:true,operation_id:'bad'},{}]){
    const r=run({grant});await r.work;expect(r.send).not.toHaveBeenCalled();expect(calls(r.rpc)).not.toContain('canvas_media_complete');
  }
  const disabled=run({denyRoute:true});expect(await disabled.work).toBe('halted');expect(calls(disabled.rpc)).not.toContain('canvas_media_begin_window');
  const unknown=run({throwOnSend:true});expect(await unknown.work).toBe('halted');expect(unknown.send).toHaveBeenCalledTimes(1);
  expect(unknown.rpc).toHaveBeenLastCalledWith('canvas_media_halt',expect.objectContaining({p_reason:'unknown_outcome'}));expect(calls(unknown.rpc)).not.toContain('canvas_media_complete');
});
