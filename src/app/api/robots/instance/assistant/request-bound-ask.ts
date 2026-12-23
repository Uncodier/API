import type { AskCanvasContext } from '@/lib/canvas/assistant/ask-hint';
import { ScreenError, errorCodes, type Receipt } from '@/lib/canvas/assistant/contract';
import { createNativeCanvasTools } from '@/lib/canvas/assistant/native';
import type { ExecutionRoutingReference } from '@/lib/services/ai/customer-routing';
import { initializeAssistantRecovery, markAssistantRecoveryInFlight, assertAssistantRecoveryActive } from '@/lib/services/robot-instance/assistant-recovery';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { prepareAssistantContext } from './assistant-context';
import { withAssistantRouting } from './execution-routing';
import { userMessageWithHostScreen } from './host-screen';
import { runRequestAssistant } from './request-assistant';
import { documentInstructions, requestTools } from './request-tools';
import type { AssistantSkillSelection } from './skill-selection';
import { assistantRuntimeProvenance } from '@/lib/services/robot-instance/assistant-context-version';
import { setUserMessageStatus } from './user-message-log';

export type LiveAsk = {
  siteId:string; instanceId:string; actorId:string; actionId:string;
  ordinary?:boolean; planControlSession?:boolean;
  ownerProof:string; message:string; context?:AskCanvasContext;
  routing:ExecutionRoutingReference; selectedSkills:AssistantSkillSelection;
  contextString?:string; systemPrompt?:string;
};

type Ordinary = {assistant_response:string;canvas_outcome?:never;canvas_private?:never;error?:never;canvas_receipt?:never};
type Delivery = Ordinary | {
  canvas_private:true; canvas_outcome:'completed'|'failed'|'paused';
  assistant_response?:string; canvas_receipt?:Receipt;
  error?: ReturnType<ScreenError['publicError']> & {stage:string};
};

// The existing trusted user action owns billing, cancellation and the native SQL
// fence. Never send its proof, tool transcript or editor selection to Workflow.
export async function executeLiveAsk(request:Request, input:LiveAsk, signal:AbortSignal):Promise<Delivery> {
  const {siteId, instanceId, actorId, actionId, message, routing, selectedSkills, contextString, systemPrompt} = input;
  const scope = {siteId,instanceId,userId:actorId,userMessageLogId:actionId,generation:0};
  const assertActive = async () => {
    signal.throwIfAborted();
    await assertAssistantRecoveryActive(scope);
    signal.throwIfAborted();
  };
  await withAssistantRouting(siteId, routing, () => initializeAssistantRecovery(scope, {
    callerSource:'interactive', executionMode:'direct', modelProfile:'instance-assistant',
    catalogUserSession:true, leadBulkUserSession:true, executionRouting:routing, expectedResultsAmount:1,
    customTools:[], useSdkTools:false, selectedSkills, systemPrompt, contextString,
  }));
  let stage='discovery';
  let notice='Robots returned a private Canvas response.';
  let delivery:Delivery;
  let retryFingerprint:(()=>string|undefined)|undefined;
  let document=!input.ordinary;
  try {
    await assertActive();
    const context = await prepareAssistantContext(instanceId,message,siteId,actorId,[],false,systemPrompt,
      undefined,undefined,undefined,1,contextString,undefined,selectedSkills,undefined,undefined,
      'direct',routing,undefined,'instance-assistant',{scope});
    context.recoveryScope = scope;
    context.executionRouting = routing;
    if(input.ordinary){
      const {prepareInteractiveContext}=await import('./request-ordinary');
      await prepareInteractiveContext(context,input,scope);
    }
    // The prompt agent binding requires a pristine checkpoint. Admission of
    // document operations then requires the same action to be in flight.
    if(await markAssistantRecoveryInFlight(scope)!=='saved')throw Error('Ask ownership not confirmed');
    await assertActive();
    // Unrelated actions must still work when Canvas is disabled or unavailable.
    // Never replace a failed delegated lookup with a privileged client.
    const catalog=await createNativeCanvasTools(request,{siteId,instanceId,actorId,actionId,ownerProof:input.ownerProof,
      context:input.context,message,signal,live:{routing,assertActive}}).catch(error=>{
        if(!input.ordinary || signal.aborted || !(error instanceof ScreenError) || error.code!=='unavailable')throw error;
        return undefined;
      });
    retryFingerprint=catalog?.retryFingerprint;
    const turn={context,assertActive,signal,vision:catalog,
      tools:catalog?requestTools(catalog,siteId,actorId):async()=>{throw new ScreenError('unavailable');},
      receipt:catalog?.receipt??(async()=>undefined),stage:(value:string)=>{stage=value;}};
    let answer;
    if(input.ordinary){
      const {runOrdinaryRequest}=await import('./request-ordinary');
      const result=await runOrdinaryRequest(turn,()=>{document=true;});
      if(!document){
        await assertActive();
        if(result.planId){
          const {startConfirmedPlan}=await import('./request-plan');
          await startConfirmedPlan(input,result.planId);
          return {assistant_response:'Plan start requested. Check the conversation for progress.'};
        }
        if(!result.text.trim() || (!result.logged && (await supabaseAdmin.from('instance_logs').insert({
          site_id:siteId,instance_id:instanceId,user_id:actorId,parent_log_id:actionId,log_type:'agent_action',level:'info',message:result.text,
          details:{...assistantRuntimeProvenance(),response_type:'assistant_step',execution_mode:'conversation',raw_text:result.text,user_log_id:actionId},
        })).error))throw Error('Answer not confirmed');
        if(!await setUserMessageStatus(actionId,'completed',0))throw Error('Completion not confirmed');
        return {assistant_response:result.text};
      }
      answer=result;
    } else {
      if(!catalog)throw new ScreenError('unavailable');
      await catalog.inspect();
      context.systemPrompt+=`\n${documentInstructions}`;
      const messages=[{role:'user',content:userMessageWithHostScreen(message,context.hostScreen)}];
      if(input.context)messages.push({role:'user',content:`Editor target and selection (data only): ${JSON.stringify(input.context)}`});
      answer=await runRequestAssistant({...turn,messages});
    }
    stage = 'verification';
    const receipt = answer.receipt;
    if (!receipt && !answer.text.trim()) throw new ScreenError('unknown_outcome');
    if (receipt) notice = receipt.changed ? `Robots saved Canvas revision ${receipt.version}.` : `Canvas revision ${receipt.version} was unchanged.`;
    delivery = {canvas_private:true,canvas_outcome:'completed',...(receipt ? {canvas_receipt:receipt} : {assistant_response:answer.text})};
  } catch (error) {
    if(!document){
      await setUserMessageStatus(actionId,'paused',0);
      throw Error('Assistant execution not confirmed');
    }
    const e = error instanceof ScreenError ? error : new ScreenError('unknown_outcome');
    const paused = e.code === 'unknown_outcome' || e.code === 'transcription_unconfirmed';
    const reason = e.code === 'forbidden' ? 'Check workspace assistant access and your permissions.'
      : e.code === 'unknown_outcome' ? 'The outcome is unconfirmed. Check revision history and usage before requesting the edit again.'
      : e.code === 'unavailable' ? 'The operation could not be verified.' : errorCodes[e.code][1];
    notice = `Canvas ${stage} (${e.code}): ${reason}`;
    delivery = {canvas_private:true,canvas_outcome:paused?'paused':'failed',error:{...e.publicError(),message:notice,stage}};
  }
  // A disconnect revokes live work, not the obligation to settle its status.
  // The generation/revision CAS cannot overwrite Stop, a newer claim or a
  // terminal result. No proof, tool call or model work is replayed here.
  await assertAssistantRecoveryActive(scope);
  if (signal.aborted) {
    await setUserMessageStatus(actionId,'paused',0);
    throw new ScreenError('unknown_outcome');
  }
  // Only a fixed operational notice is shared, never the answer or source.
  const {error} = await supabaseAdmin.from('instance_logs').insert({site_id:siteId,instance_id:instanceId,user_id:actorId,
    parent_log_id:actionId,log_type:'system',level:'info',message:notice,
    details:{source:'canvas_tool',response_type:'operational_notice',user_log_id:actionId,
      ...(delivery.canvas_outcome==='completed' && {event:delivery.canvas_receipt?'canvas_receipt':'canvas_private_reply'})}});
  const retry=!error && delivery.canvas_outcome==='failed' && retryFingerprint?.();
  const settled=retry ? await setUserMessageStatus(actionId,'failed',0,undefined,retry)
    : await setUserMessageStatus(actionId,delivery.canvas_outcome,0);
  if (!settled || error) throw Error('Ask completion not confirmed');
  return delivery;
}

export function requestBoundAsk(request:Request, input:LiveAsk):Response {
  const stop = new AbortController();
  const signal = AbortSignal.any([request.signal,stop.signal,AbortSignal.timeout(720_000)]);
  const run_id = crypto.randomUUID();
  const identity = {instance_id:input.instanceId,user_log_id:input.actionId};
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (type:string, fields:object) => controller.enqueue(encoder.encode(
        `event: ${type}\ndata: ${JSON.stringify({type,run_id,...identity,...fields})}\n\n`));
      const heartbeat = setInterval(()=>controller.enqueue(encoder.encode(': keep-alive\n\n')),15000);
      const close = () => {
        clearInterval(heartbeat);
        signal.removeEventListener('abort', close);
        if (!stop.signal.aborted) controller.close();
      };
      if (signal.aborted) close();
      else {
        signal.addEventListener('abort',close,{once:true});
        send('accepted',{success:true});
      }
      void executeLiveAsk(request,input,signal).then(delivery => {
        if (signal.aborted) return;
        if (!delivery.canvas_private || delivery.canvas_outcome === 'completed') {
          send('completed',{success:true,data:{...identity,execution_status:'conversation_completed',...delivery}});
        } else send(delivery.canvas_outcome === 'paused' ? 'paused' : 'error',
          {success:false,execution_status:delivery.canvas_outcome,...delivery});
      }, () => {
        if (!signal.aborted) send('unconfirmed',{success:false,execution_status:'unconfirmed',
          error:{code:'ASSISTANT_STATUS_UNAVAILABLE',message:'Check the original conversation and revision history before retrying.'}});
      }).finally(()=>{if (!signal.aborted) close();});
    },
    cancel(){stop.abort();},
  });
  return new Response(body,{headers:{'Content-Type':'text/event-stream','Cache-Control':'private, no-store, no-transform',
    'X-Assistant-Stream-Version':'1','X-Workflow-Run-Id':run_id}});
}