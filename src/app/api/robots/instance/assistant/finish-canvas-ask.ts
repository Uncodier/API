import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assertAssistantRecoveryActive } from '@/lib/services/robot-instance/assistant-recovery';
import { fulfillCanvasRequest, type CanvasAsk } from '@/lib/canvas/assistant/native-inference';
import { ScreenError, errorCodes, type Receipt } from '@/lib/canvas/assistant/contract';
import { setUserMessageStatus } from './user-message-log';
import type { SpeechStep } from '@/lib/canvas/assistant/live-speech';

const steps:Record<SpeechStep,string>={clip:'Checked clip audio',speech:'Verified speech timing',captions:'Prepared captions',verified:'Verified saved layers'};

type CanvasDelivery =
  | {canvas_private:true;canvas_outcome:'completed';assistant_response?:string;canvas_receipt?:Receipt}
  | {canvas_private:true;canvas_outcome:'failed'|'paused';error:ReturnType<ScreenError['publicError']>};

/** Only the fresh HTTP admission's callback holds the actor's delegation. The
 * shared timeline may record a verified save status, never Canvas source, clip
 * evidence or model-generated prose. Raw answers go only to this live client. */
export async function finishCanvasAsk(request:Request,input:Omit<CanvasAsk,'assertActive'>):Promise<CanvasDelivery> {
  const {siteId,instanceId,actionId,actorId,signal}=input;
  const assertActive=async()=>{signal.throwIfAborted();await assertAssistantRecoveryActive({siteId,instanceId,userId:actorId,userMessageLogId:actionId,generation:0});};
  let delivery:CanvasDelivery;
  let notice='Robots returned a private Canvas response.';
  const progress=new Set<SpeechStep>();
  try {
    const {text,receipt}=await fulfillCanvasRequest(request,{...input,assertActive,step:step=>progress.add(step)});
    if (!text && !receipt) throw new ScreenError('unknown_outcome');
    if (receipt) notice=receipt.changed ? `Robots saved Canvas revision ${receipt.version}.` : `Canvas revision ${receipt.version} was unchanged.`;
    delivery={canvas_private:true,canvas_outcome:'completed',...(text && {assistant_response:text}),...(receipt && {canvas_receipt:receipt})};
  } catch (error) {
    if (error instanceof ScreenError && error.code!=='unknown_outcome') {
      notice=error.code==='forbidden' ? 'Robots cannot access this Canvas. Check workspace assistant access and your permissions.'
        : `Canvas: ${errorCodes[error.code][1]}`;
      delivery={canvas_private:true,canvas_outcome:'failed',error:{...error.publicError(),
        message:error.code==='forbidden'?notice:errorCodes[error.code][1]}};
    } else {
      notice='The Canvas outcome is unconfirmed. Check its revision history before requesting the edit again.';
      delivery={canvas_private:true,canvas_outcome:'paused',error:{code:'unknown_outcome',message:notice}};
    }
  }
  if(progress.size)notice=`${Array.from(progress,step=>steps[step]).join(' → ')}. ${notice}`;
  await assertActive();
  // Admission verified this action; only fixed metadata, not Canvas rows, is logged here.
  const {error}=await supabaseAdmin.from('instance_logs').insert({site_id:siteId,instance_id:instanceId,user_id:actorId,parent_log_id:actionId,
    log_type:'system',level:'info',message:notice,details:{source:'canvas_tool',response_type:'operational_notice',user_log_id:actionId}});
  if (error || !await setUserMessageStatus(actionId,delivery.canvas_outcome,0)) throw new Error('Canvas outcome could not be confirmed');
  return delivery;
}
