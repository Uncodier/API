'use workflow';

import type { runAssistantWorkflow } from '@/app/api/robots/instance/assistant/workflow';
import { runAssistantWorkflow as runAssistant } from '@/app/api/robots/instance/assistant/workflow';
import { sendWhatsAppResponse } from './whatsapp/steps';
import { sendEmailResponse } from './email/steps';
import { hasDeliverableGearResult } from './delivery-result';

/** The claimed snapshot supplies arguments and generation, never the inbound request. */
export async function runGearContinuationWorkflow(
  assistantArgs: Parameters<typeof runAssistantWorkflow>, generation: number,
) {
  'use workflow';
  const [instanceId, , siteId, userId, , , , agentType, destination] = assistantArgs;
  const userMessageLogId = assistantArgs[13]?.userMessageLogId;
  if (agentType !== 'gear' || !destination || !userMessageLogId ||
      !assistantArgs[13]?.resumeToken || !Number.isSafeInteger(generation) || generation < 1) {
    return { success: false, delivery_success: false, instance_id: instanceId };
  }
  const result = await runAssistant(...assistantArgs);
  let delivered = false;
  if (hasDeliverableGearResult(result)) {
    const scope = { instanceId, siteId, userId, userMessageLogId, generation };
    delivered = destination.includes('@')
      ? await sendEmailResponse(destination, result.assistant_response!, siteId, scope)
      : await sendWhatsAppResponse(destination, result.assistant_response!, siteId, undefined, scope);
  }
  return { ...result, success: result.success !== false, delivery_success: delivered };
}