import { createHash } from 'node:crypto';
import { admitAssistantRouting,validateAssistantInferenceAdmission,withAssistantRouting } from '@/app/api/robots/instance/assistant/execution-routing';
import { createOpenRouterClient,getOpenRouterChatModel } from '@/lib/services/ai/openrouter';
import { withCustomerOperation } from '@/lib/services/ai/customer-routing';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';
import { privateVisualMessages } from './media-vision';
import { fail } from './contract';
import { runScreenTurn } from './turn';
import type { ScreenSession } from './session';

/** Existing inference payer/credit rules only. No new provider, key, fallback,
 * tool telemetry or automatic retry of a possibly accepted generation. */
export async function prepareInference(siteId:string) {
  const routing=await admitAssistantRouting(siteId);
  if(!await validateAssistantInferenceAdmission(siteId,routing)) fail('insufficient_credits');
  return (session:ScreenSession,signal:AbortSignal)=>withAssistantRouting(siteId,routing,async()=>{
    const id=createHash('sha256').update([siteId,session.store.actor,session.instanceId,session.request.request_id].join(':')).digest('hex');
    const client=createOpenRouterClient({maxRetries:0,timeout:45000}),model=getOpenRouterChatModel();
    return withCustomerOperation(`screen:${id}`,()=>runScreenTurn(session,async(messages,tool,ordinal)=>{
      if(!await validateAssistantInferenceAdmission(siteId,routing)) fail('insufficient_credits');
      await session.inspect();signal.throwIfAborted();
      const eventId=`screen:${id}:${ordinal}`,metadata={instance_id:session.instanceId,context:'screen-assistant',attempt:ordinal,model};
      const visual=await privateVisualMessages(session,routing,model,messages);signal.throwIfAborted();
      let response;
      try {response=await client.chat.completions.create({model,user:siteId,messages:visual??messages,...(visual&&{provider:{allow_fallbacks:false,require_parameters:true}}),tools:[tool],max_tokens:3072,stream:false,
        parallel_tool_calls:false},{maxRetries:0,timeout:45000,signal});}
      catch(e) {
        const err=e as {status?:number;generationId?:string;usage?:unknown};
        if(routing.payer==='platform' && (!err?.status || err.status===408 || err.status>=500 || err.generationId || err.usage)) {
          await chargeOpenRouterUsage({siteId,eventId,metadata,usage:err?.usage,generationId:err?.generationId});
        }
        fail('unknown_outcome');
      }
      await chargeOpenRouterUsage({siteId,eventId,generationId:response.id,usage:response.usage,metadata});
      return response;
    },signal),{durableBoundary:true});
  });
}
