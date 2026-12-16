import type OpenAI from 'openai';
import { validateAssistantInferenceAdmission } from '@/app/api/robots/instance/assistant/execution-routing';
import { createOpenRouterClient,getOpenRouterChatModel } from '@/lib/services/ai/openrouter';
import type { ExecutionRoutingReference } from '@/lib/services/ai/customer-routing';
import { chargeOpenRouterUsage } from '@/lib/services/billing/openrouter-usage-billing';
import { privateVisualMessages, type CanvasVisionSource } from './media-vision';
import { fail } from './contract';

/** Shared private provider boundary. Credentials and sampled pixels never reach the workflow. */
export function canvasCompletion(siteId:string,instanceId:string,routing:ExecutionRoutingReference,operation:string,label:string,
  vision:CanvasVisionSource,signal:AbortSignal,recheck:()=>Promise<unknown>) {
  const client=createOpenRouterClient({maxRetries:0,timeout:45000}),model=getOpenRouterChatModel();
  return async(messages:OpenAI.Chat.ChatCompletionMessageParam[],tools:OpenAI.Chat.ChatCompletionTool[],ordinal:number)=>{
    if(!await validateAssistantInferenceAdmission(siteId,routing)) fail('insufficient_credits');
    await recheck();signal.throwIfAborted();
    const eventId=`${operation}:${ordinal}`,metadata={instance_id:instanceId,context:label,attempt:ordinal,model};
    const visual=await privateVisualMessages(vision,routing,model,messages);signal.throwIfAborted();
    let response;
    try {response=await client.chat.completions.create({model,user:siteId,messages:visual??messages,...(visual&&{provider:{allow_fallbacks:false,require_parameters:true}}),tools,max_tokens:3072,stream:false,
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
  };
}
