import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assertAssistantRecoveryActive } from '@/lib/services/robot-instance/assistant-recovery';
import { fulfillCanvasRequest, type CanvasAsk } from '@/lib/canvas/assistant/native-inference';
import { ScreenError, type Receipt } from '@/lib/canvas/assistant/contract';
import { setUserMessageStatus } from './user-message-log';

/** Only the fresh HTTP admission's callback holds the actor's delegation. The
 * shared timeline may record a verified save status, never Canvas source, clip
 * evidence or model-generated prose. Raw answers go only to this live client. */
export async function finishCanvasAsk(request:Request,input:Omit<CanvasAsk,'assertActive'>) {
  const {siteId,instanceId,actionId,actorId,signal}=input;
  const assertActive=async()=>{signal.throwIfAborted();await assertAssistantRecoveryActive({siteId,instanceId,userId:actorId,userMessageLogId:actionId,generation:0});};
  let status:'completed'|'paused'|'failed'='completed',receipt:Receipt|undefined,answer='';
  let notice='Robots returned a private Canvas response.';
  try {
    const result=await fulfillCanvasRequest(request,{...input,assertActive});
    receipt=result.receipt;
    if (receipt) notice=receipt.changed ? `Robots saved Canvas revision ${receipt.version}.` : `Canvas revision ${receipt.version} was unchanged.`;
    answer=result.text || (receipt?.changed ? `Canvas saved (revision ${receipt.version}).` : 'No changes to the Canvas were needed.');
  } catch (error) {
    if (error instanceof ScreenError && error.code!=='unknown_outcome') {
      status='failed';notice='Robots could not complete the Canvas request.';answer=error.message;
    } else {
      status='paused';notice=answer='The Canvas outcome is unconfirmed. Check its revision history before requesting the edit again.';
    }
  }
  await assertActive();
  // Admission verified this action; only fixed metadata, not Canvas rows, is logged here.
  const {error}=await supabaseAdmin.from('instance_logs').insert({site_id:siteId,instance_id:instanceId,user_id:actorId,parent_log_id:actionId,
    log_type:'agent_action',level:'info',message:notice,details:{source:'canvas_tool',response_type:'assistant_response',user_log_id:actionId}});
  if (error || !await setUserMessageStatus(actionId,status,0)) throw new Error('Canvas outcome could not be confirmed');
  return {assistant_response:answer,canvas_private:true as const,canvas_outcome:status,...(receipt && {canvas_receipt:receipt})};
}
