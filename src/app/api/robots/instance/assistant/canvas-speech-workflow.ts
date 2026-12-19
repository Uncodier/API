import { prepareRecoveryStep, beginRecoveryStep, guardRecoveryStep } from './assistant-recovery-steps';
import type { AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery';
import type { ExecutionRoutingReference } from '@/lib/services/ai/customer-routing';

/** A confirmed editor command needs the same durable ownership fence, not a
 * general-purpose model deciding whether to run it or call unrelated tools.
 * The selector and delegation stay exclusively on the live HTTP request. */
export async function runCanvasSpeechWorkflow(scope:AssistantRecoveryScope,routing:ExecutionRoutingReference) {
  'use workflow';
  const blocked={execution_status:'unconfirmed',success:false};
  if(routing.siteId!==scope.siteId || routing.payer!=='platform' || scope.generation!==0)return blocked;
  const recovery=await prepareRecoveryStep(scope,{
    customTools:[],useSdkTools:false,callerSource:'interactive',modelProfile:'instance-assistant',
    leadBulkUserSession:true,catalogUserSession:true,executionMode:'direct',expectedResultsAmount:1,executionRouting:routing,
  });
  if(!recovery.ok || recovery.snapshot)return blocked;
  const status=await beginRecoveryStep(scope);
  if(status!=='saved' || !await guardRecoveryStep(scope))return blocked;
  return {execution_status:'canvas_requested',instance_id:scope.instanceId,user_log_id:scope.userMessageLogId};
}