import { BodyTooLargeError,readBoundedText } from '@/lib/security/request-body';
import { uncertainResourceEffect } from '../../tools/resource-errors';
import { ScreenError,errorCodes,fail,parseSubmission,uuid,type Submission } from './contract';
import { ScreenSession } from './session';
import { claimTurn,delegatedStore,type ScreenStore } from './store';
import { validateSelection } from './preflight';
import { recentScreenTurns } from './history';
import { finishTurn,lookup,observeTurn } from './outcome';

const json=(data:unknown,status:number)=>Response.json(data,{status,headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
export async function screenResponse(request:Request,observe:boolean|'history') {
  let possibleStart=false;
  let stage='discovery';
  let executing:{s:Submission,store:ScreenStore}|undefined;
  try {
    if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json') return json({success:false,execution_started:false,error:{code:'json_required',message:'JSON is required.'}},415);
    const store=await delegatedStore(request);
    let raw;try {raw=JSON.parse(await readBoundedText(request,observe?2048:96000));} catch(e) {fail(e instanceof BodyTooLargeError?'payload_too_large':'invalid_input');}
    if(observe==='history') return json(await recentScreenTurns(store,raw),200);
    if(observe) {
      const ref=lookup.safeParse(raw);if(!ref.success) fail('invalid_input');
      const status=await observeTurn(store,ref.data,true);return json(status,status.status==='completed'?200:202);
    }
    const s=parseSubmission(raw);
    // The editor and collection use ordinary Ask. Old references remain readable
    // through status/history, but cannot open an isolated conversation.
    if(!s.hint || s.hint.screen_key==='canvases')fail('invalid_input');
    await validateSelection(store,s);
    const owner=await claimTurn(store,s);possibleStart=true;
    if(!uuid.safeParse(owner?.instance_id).success || typeof owner.replayed!=='boolean' || (s.instance_id && owner.instance_id!==s.instance_id)) fail('unknown_outcome');
    if(owner.replayed) {const status=await observeTurn(store,s,true,s.fingerprint);return json(status,status.status==='completed'?200:202);}
    executing={s,store};
    const session=new ScreenSession(store,s,owner.instance_id),state=await session.inspect();
    if(state.current && !s.screen_read_only && state.current.permissions.update && state.current.head_version!==state.current.version) fail('stale_selection');
    const {executeScreenSession}=await import('@/app/api/robots/instance/assistant/screen/request-session');
    const answer=await executeScreenSession(session,AbortSignal.any([request.signal,AbortSignal.timeout(160000)]),value=>{stage=value;});
    stage='verification';
    await session.inspect();
    // Do not overwrite an ambiguous terminal commit with a failure, nor
    // release private text/attach a receipt before durable completion.
    executing=undefined;await finishTurn(store,s,'completed');
    const terminal=await observeTurn(store,s,false,s.fingerprint);
    if(terminal.status!=='completed') fail('unknown_outcome');
    await session.inspect(true); // recheck all live tool/asset dependencies before releasing the answer
    return json({...terminal,text:answer.text},200);
  } catch(e) {
    const err=e instanceof ScreenError?e:new ScreenError(possibleStart?'unknown_outcome':'unavailable');
    if(executing) {
      // Unknown provider/write outcomes and aborted credentials never become
      // confirmed effect-free failures. Loss of the terminal RPC leaves a
      // running tombstone which ages to unknown, never a permission to retry.
      const uncertain=uncertainResourceEffect(err.code);
      try {await finishTurn(executing.store,executing.s,uncertain?'unknown':'failed');} catch {/* observe later */}
    }
    return json({success:false,execution_started:!!observe || possibleStart || err.code==='unknown_outcome' || err.code==='operation_mismatch',
      error:{...err.publicError(),stage:observe?'verification':stage}},errorCodes[err.code][0]);
  }
}
