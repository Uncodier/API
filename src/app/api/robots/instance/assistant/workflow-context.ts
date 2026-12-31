import { privateAskInstruction } from './private-ask-instruction';
import { prepareAssistantContext, bindDirectPromptAgentStep } from './steps';
import type { AssistantSkillSelection } from './skill-selection';
import type { AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery';
import type { AssistantExecutionMode } from './execution-mode';
import type { AssistantContext } from './types';
import type { AssistantRecoverySnapshot } from '@/lib/services/robot-instance/assistant-recovery-schema';

export type WorkflowOptions = {
  desktop?: AssistantContext['desktop'];
  reasoningEffort?: AssistantContext['executionOptions']['reasoningEffort'];
  askReview?: AssistantContext['askReview'];
  requestDeadline?: number;
  confirmedStartId?: string;
  modelProfile?: 'instance-assistant';
  planControlSession?: true;
  connectorIdHint?: string;
  callerSource?: 'interactive' | 'background';
  leadBulkUserSession?: true;
  catalogUserSession?: true;
  silentContinue?: boolean;
  selectedSkills?: AssistantSkillSelection;
  approvedImport?: { url: string; sha256: string; userId: string };
  userMessageLogId?: string;
  resumeToken?: string;
  executionMode?: AssistantExecutionMode;
  resumePlanId?: string;
  executionRouting?: import('@/lib/services/ai/customer-routing').ExecutionRoutingReference;
};

/** Workflow-side preparation: only the imported steps perform I/O. */
export async function prepareWorkflowContext(input: {
  recoveryScope: AssistantRecoveryScope; snapshot?: AssistantRecoverySnapshot; message: string;
  options?: WorkflowOptions; isSilentContinue: boolean; handoff: boolean;
  customTools: any[]; useSdkTools: boolean; systemPrompt?: string; agentType?: string;
  userPhone?: string; instanceNodeId?: string; expectedResultsAmount?: number;
  contextString?: string; toolOverrides?: Record<string, any>;
}) {
  const { recoveryScope, snapshot, message, options, isSilentContinue, handoff, customTools, useSdkTools,
    systemPrompt, agentType, userPhone, instanceNodeId, expectedResultsAmount, contextString, toolOverrides } = input;
  const { instanceId, siteId, userId, userMessageLogId } = recoveryScope;
  // A redelivered preparation can re-read the same scoped history, never a
  // second user action. Deferred summary work belongs to completion, not setup.
  const context = await prepareAssistantContext(
    instanceId,
    message,
    siteId,
    userId,
    customTools,
    useSdkTools,
    systemPrompt,
    agentType,
    userPhone,
    instanceNodeId,
    expectedResultsAmount,
    contextString,
    toolOverrides,
    options?.selectedSkills,
    options?.approvedImport,
    undefined,
    options?.executionMode,
    options?.executionRouting,
    undefined, // orphanPlanId
    options?.modelProfile,
    { scope: recoveryScope, reasoningEffort: options?.reasoningEffort },
  );
  context.callerSource = options?.callerSource;
  // A resumed workflow builds a new prompt and can select a different agent. Require
  // a new human turn for private connector reads; a snapshot is not fresh admission.
  context.catalogUserSession = !snapshot && !instanceNodeId && options?.executionMode === 'direct' &&
    options.callerSource === 'interactive' && options.catalogUserSession === true &&
    await bindDirectPromptAgentStep(recoveryScope, context.connectorAgentId) ? true : undefined;
  context.leadBulkUserSession = options?.leadBulkUserSession;
  if (handoff) context.connectorAgentId = undefined;
  context.connectorIdHint = options?.connectorIdHint;
  context.systemPrompt += privateAskInstruction(context.catalogUserSession === true, context.connectorIdHint);
  const partialHistory = '\nEarlier completed batches are archived. Use confirmed receipts and recheck missing evidence with authorized reads. Never replay an earlier effect.';
  if (snapshot?.history) context.systemPrompt += partialHistory;
  // This capability is neither serialized into a recovery snapshot nor inherited by a child executor.
  context.planControlSession = !isSilentContinue && !snapshot && !options?.resumeToken && options?.planControlSession === true &&
    options.catalogUserSession === true && options.callerSource === 'interactive' && options.executionMode === 'direct' &&
    options.userMessageLogId === userMessageLogId && !instanceNodeId && !agentType && !userPhone && !options.connectorIdHint &&
    !options.approvedImport && !toolOverrides && !useSdkTools && !customTools.length && (!systemPrompt || systemPrompt === 'answer') &&
    (expectedResultsAmount ?? 1) === 1 && options.selectedSkills?.skill_mode !== 'required' && !options.selectedSkills?.skills.length &&
    context.hasLinkedRequirement === false && !context.executionOptions.requirement_id && context.instance?.user_id === userId ? true : undefined;
  if (context.planControlSession) recoveryScope.generation = 0;
  context.recoveryScope = recoveryScope;
  context.interactiveRecovery = true;
  if (options?.desktop) {
    const { scope } = options.desktop;
    if (scope.userId !== userId || scope.instanceId !== instanceId || scope.siteId !== siteId ||
        snapshot || isSilentContinue || handoff || options.resumePlanId || options.planControlSession ||
        options.executionMode !== 'direct' || options.callerSource !== 'interactive' || instanceNodeId ||
        context.hasLinkedRequirement || context.executionOptions.requirement_id) return null;
    context.desktop = options.desktop;
  }
  context.settledRecovery = snapshot?.settledRecovery;
  context.executionMode = options?.executionMode;
  if (options?.reasoningEffort) context.executionOptions.reasoningEffort = options.reasoningEffort;
  if (options?.askReview) context.askReview = options.askReview;
  context.nodeContinuation = snapshot?.continuation;
  context.conversationRecoveryOnly = snapshot?.conversationOnly === true;
  const maintenance = context.pendingCompaction && context.executionRouting && context.executionOptions.ai_model &&
    !snapshot && !instanceNodeId && !isSilentContinue && options?.callerSource === 'interactive'
    ? { cursorLogId: context.pendingCompaction.cursorLogId, routing: context.executionRouting,
        instanceId, userId, provider: context.executionOptions.provider, model: context.executionOptions.ai_model }
    : undefined;
  return { context, maintenance, partialHistory };
}

export function restoreWorkflowInputs(execution: AssistantRecoverySnapshot['execution'], options?: WorkflowOptions) {
  const { customTools, useSdkTools, systemPrompt, agentType, userPhone, instanceNodeId, expectedResultsAmount,
    contextString, toolOverrides } = execution;
  const restored: WorkflowOptions = {
    ...options,
    selectedSkills: execution.selectedSkills as AssistantSkillSelection | undefined,
    approvedImport: execution.approvedImport as WorkflowOptions['approvedImport'],
    // The claimed snapshot, not the new request, owns continuation intent.
    modelProfile: execution.modelProfile, reasoningEffort: execution.reasoningEffort, askReview: execution.askReview,
    resumePlanId: execution.resumePlanId, executionMode: execution.executionMode, executionRouting: execution.executionRouting,
    callerSource: execution.callerSource, connectorIdHint: execution.connectorIdHint,
    catalogUserSession: undefined, leadBulkUserSession: undefined,
  };
  return { customTools, useSdkTools, systemPrompt, agentType, userPhone, instanceNodeId, expectedResultsAmount,
    contextString, toolOverrides, options: restored };
}
