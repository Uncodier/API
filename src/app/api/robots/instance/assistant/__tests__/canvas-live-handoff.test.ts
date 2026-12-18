import {assistantResponseStream} from '../response-stream';
import {randomUUID} from 'node:crypto';
import {parseAskCanvasHint} from '@/lib/canvas/assistant/ask-hint';

jest.mock('../response-action-status',()=>({readResponseActionStatus:jest.fn()}));
const instance=randomUUID(),action=randomUUID(),pin=randomUUID();
const run=(id=action)=>({runId:'local-workflow',status:Promise.resolve('completed'),returnValue:Promise.resolve({
  execution_status:'canvas_requested',instance_id:instance,user_log_id:id,assistant_response:'untrusted result'})});
it('sends an actual Canvas answer only from the matching request-local callback, once',async()=>{
  const answer={assistant_response:'Authorized private answer',canvas_private:true as const,canvas_outcome:'completed' as const};
  const fulfill=jest.fn(async()=>answer);
  const wire=await assistantResponseStream(run(),instance,action,{fulfillCanvas:fulfill}).text();
  expect(fulfill).toHaveBeenCalledTimes(1);expect(wire).toContain('event: completed');expect(wire).toContain(answer.assistant_response);
  expect(wire).not.toContain('untrusted result');
  const stale=await assistantResponseStream(run(randomUUID()),instance,action,{fulfillCanvas:fulfill}).text();
  expect(stale).toContain('event: unconfirmed');expect(stale).not.toContain('event: completed');expect(fulfill).toHaveBeenCalledTimes(1);
  expect(await assistantResponseStream(run(),instance,action).text()).toContain('event: unconfirmed');
});
it('aborts private work when the stream reader leaves; never starts a replacement',async()=>{
  let entered!:()=>void;const started=new Promise<void>(r=>{entered=r;});let stopped=false;
  const fulfill=jest.fn((signal:AbortSignal)=>new Promise<never>((_,reject)=>{entered();signal.addEventListener('abort',()=>{stopped=true;reject(Error());},{once:true});}));
  const reader=assistantResponseStream(run(),instance,action,{fulfillCanvas:fulfill}).body!.getReader();await reader.read();await started;
  await reader.cancel();expect(stopped).toBe(true);expect(fulfill).toHaveBeenCalledTimes(1);
});
it('passes only an immutable selector, including a read-only current head, never accepts authored input as a hint',()=>{
  const raw={canvas_id:pin,version:3,read_only:true,selection:[{kind:'layer',id:'clip'}],playhead_ms:0};
  expect(parseAskCanvasHint(raw)).toEqual({readOnly:true,hint:{schema_version:1,screen_key:'canvases',resource:{kind:'canvas',id:pin,version:3},selection:raw.selection,view:{mode:'design',playhead_ms:0}}});
  for(const extra of [{html:'not metadata'},{selection:[{kind:'layer',id:'clip',transcript:'private'}]},{read_only:undefined},{version:0}])expect(()=>parseAskCanvasHint({...raw,...extra})).toThrow();
  expect(parseAskCanvasHint(undefined)).toBeUndefined();
});
