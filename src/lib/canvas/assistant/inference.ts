import { canvasCompletion } from './completion';
import { createHash } from 'node:crypto';
import { admitAssistantRouting,validateAssistantInferenceAdmission,withAssistantRouting } from '@/app/api/robots/instance/assistant/execution-routing';
import { withCustomerOperation } from '@/lib/services/ai/customer-routing';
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
    const operation=`screen:${id}`;
    const complete=canvasCompletion(siteId,session.instanceId,routing,operation,'screen-assistant',session,signal,()=>session.inspect());
    return withCustomerOperation(operation,()=>runScreenTurn(session,(messages,tool,ordinal)=>complete(messages,[tool],ordinal),signal),{durableBoundary:true});
  });
}
