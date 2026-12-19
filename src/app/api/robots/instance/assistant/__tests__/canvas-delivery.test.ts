import {randomBytes,randomUUID} from 'node:crypto';
import {finishCanvasAsk} from '../finish-canvas-ask';
import {fulfillCanvasRequest} from '@/lib/canvas/assistant/native-inference';
import {ScreenError} from '@/lib/canvas/assistant/contract';
import {supabaseAdmin} from '@/lib/database/supabase-client';
import {assertAssistantRecoveryActive} from '@/lib/services/robot-instance/assistant-recovery';
import {setUserMessageStatus} from '../user-message-log';

jest.mock('@/lib/canvas/assistant/native-inference',()=>({fulfillCanvasRequest:jest.fn()}));
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{from:jest.fn()}}));
jest.mock('@/lib/services/robot-instance/assistant-recovery',()=>({assertAssistantRecoveryActive:jest.fn()}));
jest.mock('../user-message-log',()=>({setUserMessageStatus:jest.fn()}));
const [siteId,instanceId,actorId,actionId,id]=Array.from({length:5},()=>randomUUID());
const request=new Request('https://api.example.invalid');
const scope={siteId,instanceId,actorId,actionId,ownerProof:randomBytes(32).toString('hex'),message:'Inspect the timeline',
  routing:{siteId,payer:'platform' as const},signal:new AbortController().signal};
const receipt={canvas_id:id,version:2,changed:true,saved:true as const,editor_path:`/canvas/${id}?version=2`};
const insert=jest.fn();
const noticeLog={parent_log_id:actionId,log_type:'system',details:{source:'canvas_tool',response_type:'operational_notice',user_log_id:actionId}};
beforeEach(()=>{jest.resetAllMocks();(supabaseAdmin.from as jest.Mock).mockReturnValue({insert});insert.mockResolvedValue({error:null});jest.mocked(setUserMessageStatus).mockResolvedValue(true);});
it('returns private text only in the live response; no model text, document or admission proof in shared logs',async()=>{
  const speech=`Speech excerpt ${randomUUID()}`;jest.mocked(fulfillCanvasRequest).mockResolvedValue({text:speech});
  expect(await finishCanvasAsk(request,scope)).toEqual({assistant_response:speech,canvas_private:true,canvas_outcome:'completed'});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining(noticeLog));
  const log=JSON.stringify(insert.mock.calls);expect(log).not.toContain(speech);expect(log).not.toContain(scope.ownerProof);expect(log).not.toContain(scope.message);
  expect(setUserMessageStatus).toHaveBeenCalledWith(actionId,'completed',0);
});
it.each([true,false])('reports only the receipt, without invented prose (changed: %s)',async changed=>{
  const saved={...receipt,changed};jest.mocked(fulfillCanvasRequest).mockResolvedValue({text:'',receipt:saved});
  expect(await finishCanvasAsk(request,scope)).toEqual({canvas_private:true,canvas_receipt:saved,canvas_outcome:'completed'});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({...noticeLog,message:changed?'Robots saved Canvas revision 2.':'Canvas revision 2 was unchanged.'}));
  expect(JSON.stringify(insert.mock.calls)).not.toContain(id);
});
it('delivers a public Canvas diagnostic as an error, not as model text or a shared detail',async()=>{
  const conflict=new ScreenError('version_conflict',11);jest.mocked(fulfillCanvasRequest).mockRejectedValueOnce(conflict);
  expect(await finishCanvasAsk(request,scope)).toEqual({canvas_private:true,canvas_outcome:'failed',error:conflict.publicError()});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({...noticeLog,message:'Canvas: The head changed. Compare revisions before making a new edit.'}));
  expect(setUserMessageStatus).toHaveBeenCalledWith(actionId,'failed',0);
  expect(fulfillCanvasRequest).toHaveBeenCalledTimes(1);
});
it('returns a safe actionable denial and a history of completed phases without private data',async()=>{
  const reason=new ScreenError('forbidden');reason.message=randomUUID();
  jest.mocked(fulfillCanvasRequest).mockImplementationOnce(async(_,input)=>{input.step?.('clip');throw reason;});
  const result=await finishCanvasAsk(request,scope);
  expect(result).toMatchObject({canvas_outcome:'failed',error:{code:'forbidden',message:expect.stringMatching(/workspace assistant access/i)}});
  expect(insert.mock.calls[0][0].message).toMatch(/Checked clip audio.*permissions/);
  expect(JSON.stringify([result,insert.mock.calls])).not.toContain(reason.message);
});
it('a lost response is never retried or logged as saved; cancellation withholds even already-computed private text',async()=>{
  jest.mocked(fulfillCanvasRequest).mockRejectedValueOnce(new ScreenError('unknown_outcome'));
  expect(await finishCanvasAsk(request,scope)).toEqual({canvas_private:true,canvas_outcome:'paused',error:{code:'unknown_outcome',message:expect.stringMatching(/check its revision history/i)}});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining(noticeLog));
  expect(setUserMessageStatus).toHaveBeenCalledWith(actionId,'paused',0);expect(fulfillCanvasRequest).toHaveBeenCalledTimes(1);
  insert.mockClear();jest.mocked(fulfillCanvasRequest).mockResolvedValue({text:'private text'});
  jest.mocked(assertAssistantRecoveryActive).mockRejectedValue(Error('no active action'));
  await expect(finishCanvasAsk(request,scope)).rejects.toThrow();expect(insert).not.toHaveBeenCalled();
});
