import {randomBytes,randomUUID} from 'node:crypto';
import {executeLiveAsk,requestBoundAsk} from '../request-bound-ask';
import {runRequestAssistant} from '../request-assistant';
import {ScreenError} from '@/lib/canvas/assistant/contract';
import {supabaseAdmin} from '@/lib/database/supabase-client';
import {assertAssistantRecoveryActive} from '@/lib/services/robot-instance/assistant-recovery';
import {setUserMessageStatus} from '../user-message-log';
import {notifyEnrolledPlans} from '../enrollment-event';
jest.mock('../enrollment-event',()=>({notifyEnrolledPlans:jest.fn()}));

jest.mock('../request-assistant',()=>({runRequestAssistant:jest.fn()}));
jest.mock('../request-ordinary',()=>({prepareInteractiveContext:async()=>{},runOrdinaryRequest:async(turn:any,protect:()=>void)=>{
  await turn.tools();protect();return jest.requireMock('../request-assistant').runRequestAssistant(turn);
}}));
jest.mock('../assistant-context',()=>({prepareAssistantContext:async()=>({systemPrompt:'Original'})}));
jest.mock('../request-tools',()=>({requestTools:jest.fn()}));
jest.mock('../execution-routing',()=>({withAssistantRouting:(_s:any,_r:any,run:any)=>run()}));
jest.mock('@/lib/canvas/assistant/native',()=>({createNativeCanvasTools:async()=>({inspect:async()=>[],receipt:()=>mockReceipt(),retryFingerprint:()=>mockRetry()})}));
const mockRetry=jest.fn();
const mockReceipt=jest.fn();
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{from:jest.fn()}}));
jest.mock('@/lib/services/robot-instance/assistant-recovery',()=>({assertAssistantRecoveryActive:jest.fn(),initializeAssistantRecovery:async()=>crypto.randomUUID(),
  markAssistantRecoveryInFlight:async()=>({status:'begun',turnId:crypto.randomUUID()})}));
jest.mock('../user-message-log',()=>({setUserMessageStatus:jest.fn()}));
const [siteId,instanceId,actorId,actionId,id]=Array.from({length:5},()=>randomUUID());
const request=new Request('https://api.example.invalid');
const scope={siteId,instanceId,actorId,actionId,ownerProof:randomBytes(32).toString('hex'),message:'Inspect the timeline',
  selectedSkills:{skills:[],skill_mode:'auto' as const},routing:{siteId,payer:'platform' as const},signal:new AbortController().signal};
const receipt={canvas_id:id,version:2,changed:true,saved:true as const,editor_path:`/canvas/${id}?version=2`};
const insert=jest.fn();
const noticeLog={parent_log_id:actionId,log_type:'system',details:{source:'canvas_tool',response_type:'operational_notice',user_log_id:actionId}};
beforeEach(()=>{jest.resetAllMocks();(supabaseAdmin.from as jest.Mock).mockReturnValue({insert});insert.mockResolvedValue({error:null});jest.mocked(setUserMessageStatus).mockResolvedValue(true);});
it('returns private text only in the live response; no model text, document or admission proof in shared logs',async()=>{
  const speech=`Speech excerpt ${randomUUID()}`;jest.mocked(runRequestAssistant).mockResolvedValue({text:speech});
  expect(await executeLiveAsk(request,scope,scope.signal)).toEqual({assistant_response:speech,canvas_private:true,canvas_outcome:'completed'});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({...noticeLog,details:{...noticeLog.details,event:'canvas_private_reply'}}));
  const log=JSON.stringify(insert.mock.calls);expect(log).not.toContain(speech);expect(log).not.toContain(scope.ownerProof);expect(log).not.toContain(scope.message);
  expect(setUserMessageStatus).toHaveBeenCalledWith(actionId,'completed',0,undefined,undefined,expect.any(String));
});
it.each([true,false])('reports only the receipt, without invented prose (changed: %s)',async changed=>{
  const saved={...receipt,changed};mockReceipt.mockResolvedValue(saved);jest.mocked(runRequestAssistant).mockResolvedValue({text:'',receipt:saved});
  expect(await executeLiveAsk(request,scope,scope.signal)).toEqual({canvas_private:true,canvas_receipt:saved,canvas_outcome:'completed'});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({...noticeLog,details:{...noticeLog.details,event:'canvas_receipt'},message:changed?'Robots saved Canvas revision 2.':'Canvas revision 2 was unchanged.'}));
  expect(JSON.stringify(insert.mock.calls)).not.toContain(id);
});
it.each([true,false])('A8: settles a creator after private work even when the enrollment reply was lost (ack: %s)',async acknowledged=>{
  const enrolled = randomUUID();
  jest.mocked(runRequestAssistant).mockResolvedValue({text:'Only the authorized reply',receipt,
    ...(acknowledged && {enrolledPlanIds:[enrolled]})});
  const result=await executeLiveAsk(request,{...scope,planControlSession:true},scope.signal);
  expect(result).toMatchObject({canvas_receipt:receipt,canvas_outcome:'completed'});
  const calls=jest.mocked(setUserMessageStatus).mock.calls;
  expect(calls).toEqual([[actionId,'completed',0,undefined,undefined,expect.any(String)]]);
  expect(jest.mocked(notifyEnrolledPlans).mock.calls).toEqual(acknowledged?[[[enrolled]]]:[]);
  if (acknowledged) expect(jest.mocked(notifyEnrolledPlans).mock.invocationCallOrder[0])
    .toBeGreaterThan(jest.mocked(setUserMessageStatus).mock.invocationCallOrder[0]);
  expect(JSON.stringify(insert.mock.calls)).not.toContain('Only the authorized reply');
  expect(runRequestAssistant).toHaveBeenCalledTimes(1);
});
it('delivers a public Canvas diagnostic as an error, not as model text or a shared detail',async()=>{
  const conflict=new ScreenError('version_conflict',11);jest.mocked(runRequestAssistant).mockRejectedValueOnce(conflict);
  expect(await executeLiveAsk(request,scope,scope.signal)).toMatchObject({canvas_private:true,canvas_outcome:'failed',error:{code:'version_conflict',current_version:11,stage:'discovery'}});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining({...noticeLog,message:expect.stringContaining('version_conflict')}));
  expect(setUserMessageStatus).toHaveBeenCalledWith(actionId,'failed',0,undefined,undefined,expect.any(String));
  expect(runRequestAssistant).toHaveBeenCalledTimes(1);
});
it('only attaches a no-effect fingerprint to a confirmed failure, never an uncertain or completed turn',async()=>{
  const fingerprint=randomBytes(32).toString('hex');mockRetry.mockReturnValue(fingerprint);
  jest.mocked(runRequestAssistant).mockRejectedValueOnce(new ScreenError('decoder_unavailable'))
    .mockRejectedValueOnce(new ScreenError('unknown_outcome')).mockResolvedValueOnce({text:'Done'});
  for(let i=0;i<3;i++)await executeLiveAsk(request,scope,scope.signal);
  expect(jest.mocked(setUserMessageStatus).mock.calls).toEqual([[actionId,'failed',0,undefined,fingerprint,expect.any(String)],
    [actionId,'paused',0,undefined,undefined,expect.any(String)],[actionId,'completed',0,undefined,undefined,expect.any(String)]]);
  expect(JSON.stringify(insert.mock.calls)).not.toContain(fingerprint);
});

it('returns a safe actionable denial and the failed stage without private data',async()=>{
  const reason=new ScreenError('forbidden');reason.message=randomUUID();
  jest.mocked(runRequestAssistant).mockImplementationOnce(async input=>{input.stage?.('audio');throw reason;});
  const result=await executeLiveAsk(request,scope,scope.signal);
  expect(result).toMatchObject({canvas_outcome:'failed',error:{code:'forbidden',message:expect.stringMatching(/workspace assistant access/i)}});
  expect(insert.mock.calls[0][0].message).toMatch(/Canvas audio.*permissions/);
  expect(JSON.stringify([result,insert.mock.calls])).not.toContain(reason.message);
});
it('a lost response is never retried or logged as saved; cancellation withholds even already-computed private text',async()=>{
  jest.mocked(runRequestAssistant).mockRejectedValueOnce(new ScreenError('unknown_outcome'));
  expect(await executeLiveAsk(request,scope,scope.signal)).toMatchObject({canvas_private:true,canvas_outcome:'paused',error:{code:'unknown_outcome',message:expect.stringMatching(/check revision history/i)}});
  expect(insert).toHaveBeenCalledWith(expect.objectContaining(noticeLog));
  expect(setUserMessageStatus).toHaveBeenCalledWith(actionId,'paused',0,undefined,undefined,expect.any(String));expect(runRequestAssistant).toHaveBeenCalledTimes(1);
  insert.mockClear();jest.mocked(runRequestAssistant).mockResolvedValue({text:'private text'});
  jest.mocked(assertAssistantRecoveryActive).mockRejectedValue(Error('no active action'));
  await expect(executeLiveAsk(request,scope,scope.signal)).rejects.toThrow();expect(insert).not.toHaveBeenCalled();
});

it('aborts the in-flight request on stream cancellation and never restarts it',async()=>{
  let paused!:()=>void;const settled=new Promise<void>(resolve=>{paused=resolve;});
  jest.mocked(setUserMessageStatus).mockImplementationOnce(async()=>{paused();return true;});
  let entered!:()=>void;const started=new Promise<void>(r=>{entered=r;});let stopped=false;
  jest.mocked(runRequestAssistant).mockImplementation(({signal})=>new Promise<never>((_,reject)=>{
    entered();signal.addEventListener('abort',()=>{stopped=true;reject(Error());},{once:true});
  }));
  const reader=requestBoundAsk(request,scope).body!.getReader();await reader.read();await started;
  await reader.cancel();expect(stopped).toBe(true);expect(runRequestAssistant).toHaveBeenCalledTimes(1);
  await settled;expect(setUserMessageStatus).toHaveBeenCalledWith(actionId,'paused',0,undefined,undefined,expect.any(String));
  expect(insert).not.toHaveBeenCalled();
});
