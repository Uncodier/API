import { start } from 'workflow/api';
import { checkpointAssistantRecovery } from '@/lib/services/robot-instance/assistant-recovery';
import { runAssistantWorkflow } from './workflow';
import type { LiveAsk } from './request-bound-ask';

// Only the plan-control tool's confirmed receipt can reach this boundary.
// Neither the live catalog nor the model transcript goes to Workflow.
export async function startConfirmedPlan(input:LiveAsk,planId:string,turnId:string) {
  const {instanceId,siteId,actorId,actionId,message,routing}=input;
  const scope={instanceId,siteId,userId:actorId,userMessageLogId:actionId,generation:0,turnId};
  if(!input.planControlSession || await checkpointAssistantRecovery(scope,{messages:[{role:'user',content:message}]})!=='saved') {
    throw Error('Plan checkpoint unavailable');
  }
  await start(runAssistantWorkflow,[instanceId,message,siteId,actorId,[],false,input.systemPrompt,undefined,undefined,
    undefined,1,input.contextString,undefined,{userMessageLogId:actionId,executionMode:'direct',executionRouting:routing,
      modelProfile:'instance-assistant',callerSource:'background',confirmedStartId:planId}]);
}
