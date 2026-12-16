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
beforeEach(()=>{jest.resetAllMocks();(supabaseAdmin.from as jest.Mock).mockReturnValue({insert});insert.mockResolvedValue({error:null});jest.mocked(setUserMessageStatus).mockResolvedValue(true);});
it('returns private text only in the live response; no model text, document or admission proof in shared logs',async()=>{
  const speech=`Speech excerpt ${randomUUID()}`;jest.mocked(fulfillCanvasRequest).mockResolvedValue({text:speech});
  expect(await finishCanvasAsk(request,scope)).toEqual({assistant_response:speech,canvas_private:true,canvas_outcome:'completed'});
  const log=JSON.stringify(insert.mock.calls);expect(log).not.toContain(speech);expect(log).not.toContain(scope.ownerProof);expect(log).not.toContain(scope.message);
  expect(setUserMessageStatus).toHaveBeenCalledWith(actionId,'completed',0);
});
it('confirms a save from a revision receipt rather than announcing the tool request as success',async()=>{
  jest.mocked(fulfillCanvasRequest).mockResolvedValue({text:'',receipt});
  expect(await finishCanvasAsk(request,scope)).toMatchObject({canvas_receipt:receipt,canvas_outcome:'completed'});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({parent_log_id:actionId,message:'Robots saved Canvas revision 2.'}));
  expect(JSON.stringify(insert.mock.calls)).not.toContain(id);
});
it('a lost response is never retried or logged as saved; cancellation withholds even already-computed private text',async()=>{
  jest.mocked(fulfillCanvasRequest).mockRejectedValueOnce(new ScreenError('unknown_outcome'));
  expect(await finishCanvasAsk(request,scope)).toMatchObject({canvas_outcome:'paused'});
  expect(setUserMessageStatus).toHaveBeenCalledWith(actionId,'paused',0);expect(fulfillCanvasRequest).toHaveBeenCalledTimes(1);
  insert.mockClear();jest.mocked(fulfillCanvasRequest).mockResolvedValue({text:'private text'});
  jest.mocked(assertAssistantRecoveryActive).mockRejectedValue(Error('no active action'));
  await expect(finishCanvasAsk(request,scope)).rejects.toThrow();expect(insert).not.toHaveBeenCalled();
});
