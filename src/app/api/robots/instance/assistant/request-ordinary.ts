import { buildAssistantUserContent } from '@/lib/services/robot-instance/assistant-image-content';
import type { AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery';
import { bindDirectPromptAgentStep } from './direct-agent-step';
import { processAssistantTurn } from './assistant-turn-core';
import { privateAskInstruction } from './private-ask-instruction';
import { userMessageWithHostScreen } from './host-screen';
import { documentInstructions } from './request-tools';
import { RequestCatalog } from './request-catalog';
import { runRequestAssistant, type RequestTurn } from './request-assistant';
import type { LiveAsk } from './request-bound-ask';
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
export async function runOrdinaryRequest(turn:Omit<RequestTurn,'messages'>,protect:()=>void) {
  const {context}=turn;
  const content=buildAssistantUserContent(userMessageWithHostScreen(context.initialMessage,context.hostScreen),context.imageAssets);
  let logged=true;
  let answer:Awaited<ReturnType<typeof runRequestAssistant>>|undefined;
  const result=await processAssistantTurn(context,[{role:'user',content}],undefined,async(messages,options,plan)=>{
    const ordinary=new RequestCatalog(options.custom_tools??[],plan,protect);
    answer=await runRequestAssistant({...turn,messages,ordinary,
      context:{...context,systemPrompt:`${options.system_prompt}\nUse ordinary tools for unrelated tasks, including code-authored HTML canvas. Once you read private Canvas data you cannot send it to other tools. ${documentInstructions}`}});
    logged=ordinary.settled();
    // No document message or tool argument crosses the executor boundary.
    return {text:answer.text,messages:answer.continuation??[],isDone:true};
  });
  if(result.creditExhausted || result.recoveryUnavailable || result.interrupted)throw Error('Turn unavailable');
  return {text:result.text as string,receipt:answer?.receipt,planId:result.requestedPlanId as string|undefined,
    logged};
}
