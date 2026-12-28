import { buildAssistantUserContent } from '@/lib/services/robot-instance/assistant-image-content';
import type { AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery';
import { bindDirectPromptAgentStep } from './direct-agent-step';
import { processAssistantTurn } from './assistant-turn-core';
import { privateAskInstruction } from './private-ask-instruction';
import { userMessageWithHostScreen } from './host-screen';
import { RequestCatalog } from './request-catalog';
import { runRequestAssistant, type RequestTurn } from './request-assistant';
import type { LiveAsk } from './request-bound-ask';
import type { SalesContractDispatch } from '@/lib/sales-contracts/tools';
import type { AssistantContext } from './types';

export async function prepareInteractiveContext(context:AssistantContext,input:LiveAsk,scope:AssistantRecoveryScope) {
  context.callerSource='interactive';
  context.interactiveRecovery=true;
  context.leadBulkUserSession=true;
  if(await bindDirectPromptAgentStep(scope,context.connectorAgentId)){
    context.catalogUserSession=true;
    context.initialPrivatePreflight=true;
  }
  if(input.planControlSession && !context.hasLinkedRequirement && !context.executionOptions.requirement_id &&
    context.instance.user_id===scope.userId)context.planControlSession=true;
  context.systemPrompt+=privateAskInstruction(!!context.catalogUserSession);
}

/** Reuse the ordinary host's tool construction, file/requirement guards, and
 * private connector policy. Only the live executor can access document tools. */
export async function runOrdinaryRequest(turn:Omit<RequestTurn,'messages'>,protect:()=>void, pinned=false,
  salesContracts?: SalesContractDispatch, recruitment?: import('@/lib/hr/recruitment').RecruitmentDispatch,
  beforeOnboard?: () => Promise<void>) {
  const {context}=turn;
  const scope=context.recoveryScope;
  if (!scope?.turnId || scope.generation!==0 || scope.instanceId!==context.executionOptions.instance_id ||
      scope.siteId!==context.executionOptions.site_id || scope.userId!==context.executionOptions.user_id) {
    throw Error('Live tool scope unavailable');
  }
  const content=buildAssistantUserContent(userMessageWithHostScreen(context.initialMessage,context.hostScreen),context.imageAssets);
  let logged=true;
  let answer:Awaited<ReturnType<typeof runRequestAssistant>>|undefined;
  let ordinary: RequestCatalog | undefined;
  const result=await processAssistantTurn(context,[{role:'user',content}],undefined,{
    access: {
      siteId:scope.siteId, userId:scope.userId, instanceId:scope.instanceId, actionId:scope.userMessageLogId,
      ...(!pinned && !context.hasLinkedRequirement && salesContracts && { salesContracts }),
      ...(!pinned && !context.hasLinkedRequirement && recruitment && { recruitment }),
      ...(!pinned && !context.hasLinkedRequirement && beforeOnboard && { beforeOnboard }),
      adapter:turn.adapter,inspect:turn.tools, restricted:()=>ordinary?.restrictedDiscovery() ?? true,
    },
    async execute(messages,options,plan){
      ordinary=new RequestCatalog(options.custom_tools??[],plan,protect,pinned);
      answer=await runRequestAssistant({...turn,messages,ordinary,
        context:{...context,systemPrompt:`${options.system_prompt}\nNever transfer private data or derivatives. Independent native reads may share a batch or use a fresh, isolated view after a rejected transfer.${pinned ? ' A resource is selected. Inspect its authorized context through tools before acting. Do not substitute another target.' : ''}`}});
      logged=ordinary.settled();
      // No document message or tool argument crosses the executor boundary.
      return {text:answer.text,messages:answer.continuation??[],isDone:true};
    },
  });
  if(result.creditExhausted || result.recoveryUnavailable || result.interrupted)throw Error('Turn unavailable');
  return {text:result.text as string,receipt:answer?.receipt,released:answer?.released,planId:result.requestedPlanId as string|undefined,
    enrolledPlanIds:result.enrolledPlanIds as string[]|undefined,logged};
}
