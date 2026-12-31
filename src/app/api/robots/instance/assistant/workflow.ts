'use workflow';
import { createHook, sleep } from 'workflow';
import { publishDesktop, collectDesktop } from './desktop/steps';
import { privateAskInstruction } from './private-ask-instruction';

import { processInteractiveAssistantTurn } from './interactive-assistant-turn';
import { pauseInterruptedAssistantStep } from './interrupted-pause-step';
import { interruptedPauseMessage, type InterruptedPauseReason } from './interrupted-pause-policy';
import { prepareAssistantContext, bindDirectPromptAgentStep } from './steps';
import { getActiveInstancePlan, getContinuedPlanStep, getAssistantPlanOwnershipStep, executePlanStep, acquirePlanExecutionLockStep, releasePlanExecutionLockStep } from './plan-steps';
import { persistUserMessageStep, completeUserMessageStep, pauseUserMessageStep, pauseAssistantForCreditsStep } from './persist-and-fail-steps';
import { isInsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { isIncompleteTurn, SILENT_CONTINUE_PROMPT } from '@/lib/services/robot-instance/assistant-respawn-policy';
import type { AssistantSkillSelection } from './skill-selection';
import { prepareRecoveryStep, guardRecoveryStep, beginRecoveryStep, checkpointRecoveryStep, recoverSettledTurnStep } from './assistant-recovery-steps';
import type { AssistantRecoveryScope } from '@/lib/services/robot-instance/assistant-recovery';
import { buildAssistantUserContent } from '@/lib/services/robot-instance/assistant-image-content';
import { userMessageWithHostScreen } from './host-screen';
import type { AssistantExecutionMode } from './execution-mode';
import type { AssistantContext } from './types';

// Durable step replies can predate the distinct credit status. Only the old
// explicit credit flag is evidence of a billing stop, not exhaustion alone.
function isPlanCreditStop(receipt: { executionStatus: string; creditExhausted?: boolean }) {
  return receipt.executionStatus === 'insufficient_credits' ||
    (receipt.executionStatus === 'exhausted' && receipt.creditExhausted === true);
}

// A system prompt refresh or media hydration alone is not work. A step may
// produce several complete model/tool batches; all must be acknowledged.
function advancedConversation(before: any[], after: any[]) {
  if (!Array.isArray(after)) return false;
  const protocol = (rows: any[]) => rows.filter(row => row?.role === 'assistant' || row?.role === 'tool');
  const previous = protocol(before), current = protocol(after);
  if (current.length <= previous.length || previous.some((row,i)=>{
    const next=current[i];
    return row.role!==next.role || row.tool_call_id!==next.tool_call_id ||
      JSON.stringify(row.content)!==JSON.stringify(next.content) ||
      JSON.stringify(row.tool_calls)!==JSON.stringify(next.tool_calls);
  })) return false;
  const ids = new Set(previous.filter(row => row.role === 'tool').map(row => row.tool_call_id));
  const pending = new Set<string>();
  for (const row of current.slice(previous.length)) {
    if (row.role === 'tool') {
      if (!pending.delete(row.tool_call_id) || typeof row.content !== 'string') return false;
      continue;
    }
    if (pending.size) return false;
    const calls = row.tool_calls ?? [];
    if (!Array.isArray(calls)) return false;
    if (!calls.length && !(typeof row.content === 'string' && row.content.trim())) return false;
    for (const call of calls) {
      if (!call?.function?.name || typeof call.id !== 'string' || !call.id || ids.has(call.id)) return false;
      ids.add(call.id); pending.add(call.id);
    }
  }
  return !pending.size;
}

// A verified reviewer can replace its pending marker with a gap without
// appending a synthetic assistant response or changing earlier receipts.
function advancedReview(before:any[],after:any[]) {
  const pending=before.at(-1), feedback=after?.at(-1);
  return pending?.role==='user' && pending.name==='ask_review_pending_v1' &&
    feedback?.role==='user' && feedback.name==='ask_feedback_v1' && typeof feedback.content==='string' &&
    feedback.content.includes(`review=${pending.content}`) && before.length===after.length &&
    before.slice(0,-1).every((row,index)=>JSON.stringify(row)===JSON.stringify(after[index]));
}

export async function runAssistantWorkflow(
  instanceId: string,
  message: string,
  siteId: string,
  userId: string,
  customTools: any[],
  useSdkTools: boolean,
  systemPrompt?: string,
  agentType?: string,
  userPhone?: string,
  instanceNodeId?: string,
  expectedResultsAmount?: number,
  contextString?: string,
  toolOverrides?: Record<string, any>,
    options?: { desktop?: AssistantContext['desktop']; reasoningEffort?: AssistantContext['executionOptions']['reasoningEffort']; askReview?: AssistantContext['askReview']; requestDeadline?: number; confirmedStartId?: string; modelProfile?: 'instance-assistant'; planControlSession?: true; connectorIdHint?: string; callerSource?: 'interactive' | 'background'; leadBulkUserSession?: true; catalogUserSession?: true; silentContinue?: boolean; selectedSkills?: AssistantSkillSelection; approvedImport?: { url: string; sha256: string; userId: string } | undefined; userMessageLogId?: string; resumeToken?: string; executionMode?: AssistantExecutionMode; resumePlanId?: string; executionRouting?: import('@/lib/services/ai/customer-routing').ExecutionRoutingReference }
) {
  'use workflow';

  // The HTTP route supplies only the ID it just persisted (not a client ID).
  let userMessageLogId: string | null = options?.userMessageLogId ?? null;
  let recoveryScope: AssistantRecoveryScope | undefined;
  const checkpointUnconfirmed = new Error('Assistant checkpoint could not be confirmed; reconciliation required');
  const blockedResult = {
    instance_id: instanceId, success: false, execution_status: 'unconfirmed',
    assistant_response: undefined,
    message: 'The current status of this turn could not be confirmed.',
    instance_node_id: instanceNodeId,
  };
  // A write step reports 'paused' only after persistence. If the database or
  // step transport can't confirm the outcome, stop the workflow operationally
  // instead of running the generic model-failure handler against that revision.
  const checkpointPause = { ...blockedResult, execution_status: 'paused', code: 'ASSISTANT_CHECKPOINT_REJECTED',
    message: 'This turn is paused because its latest result could not be saved.' };
  let confirmedRevision: string | undefined;
  let confirmedWindow: unknown[] | undefined;
  async function stoppedAfter(write: ReturnType<typeof checkpointRecoveryStep> | ReturnType<typeof beginRecoveryStep>) {
    const result = await write.catch(() => 'unconfirmed' as const);
    if (typeof result === 'object' && result?.status === 'begun' && result.turnId && recoveryScope) {
      recoveryScope = { ...recoveryScope, turnId: result.turnId };
      confirmedRevision = undefined;
      return;
    }
    if (typeof result === 'object' && result?.status === 'saved' && result.revision) {
      confirmedRevision = result.revision;
      confirmedWindow = result.window;
      return;
    }
    // Legacy persisted step receipts predate revision handoff. Never retain a
    // previous turn's revision across a begin or a contextual recovery.
    confirmedRevision = undefined;
    if (result === 'paused') return checkpointPause;
    if (result === 'superseded') return { ...blockedResult, execution_status: 'superseded', message: 'This execution no longer owns the checkpoint.' };
    if (result !== 'saved') throw checkpointUnconfirmed;
  }
  async function interruptedPause(reason: InterruptedPauseReason) {
    if (!recoveryScope) return blockedResult;
    const status = await pauseInterruptedAssistantStep(recoveryScope, reason);
    if (status !== 'paused') return { ...blockedResult, execution_status: status };
    return { ...blockedResult, execution_status: 'paused', code: 'ASSISTANT_INTERRUPTED_PAUSED',
      reason, message: interruptedPauseMessage(reason) };
  }
  function pauseForCredits(actionId: string) {
    const generation = recoveryScope?.generation ?? 0;
    return recoveryScope?.turnId
      ? pauseAssistantForCreditsStep(instanceId, siteId, userId, actionId, generation, recoveryScope.turnId)
      : pauseAssistantForCreditsStep(instanceId, siteId, userId, actionId, generation);
  }
  try {
    const handoff = options?.requestDeadline !== undefined;
    if (handoff) {
      if (!Number.isSafeInteger(options?.requestDeadline) || !userMessageLogId || message || options?.resumeToken ||
          options?.confirmedStartId || options?.silentContinue || options?.planControlSession || options?.resumePlanId) return blockedResult;
      // The live transport wakes this sleep on release. Its deadline covers a
      // lost wake-up, never a retry permit or a lease on unfinished work.
      await sleep(new Date(options!.requestDeadline!));
    }
    const isSilentContinue =
      options?.silentContinue === true || message === SILENT_CONTINUE_PROMPT;
    if (isSilentContinue && (!userMessageLogId || !options?.resumeToken)) return blockedResult;
    if (!isSilentContinue && !userMessageLogId) {
      const logResult = await persistUserMessageStep(instanceId, message, siteId, userId, {
        prompt_source: 'assistant_workflow',
        selected_skills: options?.selectedSkills?.skills.map(({ slug, version }) => ({ slug, version })) ?? [],
        status: 'running', instance_node_id: instanceNodeId,
        ...(options?.executionMode ? { execution_mode: options.executionMode } : {}),
      });
      userMessageLogId = logResult.id;
    }
    if (!userMessageLogId) return blockedResult;
    recoveryScope = { instanceId, siteId, userId, userMessageLogId };
    const startId=options?.confirmedStartId;
    if(startId && (isSilentContinue || options?.resumeToken || instanceNodeId || options?.executionMode!=='direct' ||
        options.callerSource!=='background' || !options.userMessageLogId || !await guardRecoveryStep(recoveryScope)))return blockedResult;
    const recovery = startId ? {ok:true,snapshot:undefined} : await prepareRecoveryStep(recoveryScope, {
      customTools, useSdkTools, systemPrompt, agentType, userPhone, instanceNodeId,
      expectedResultsAmount, contextString, toolOverrides, selectedSkills: options?.selectedSkills,
      approvedImport: options?.approvedImport,
      executionRouting: options?.executionRouting, callerSource: options?.callerSource, connectorIdHint: options?.connectorIdHint,
      modelProfile: options?.modelProfile,
      reasoningEffort: options?.reasoningEffort, askReview: options?.askReview,
      ...(options?.catalogUserSession === true ? { catalogUserSession: true } : {}),
      ...(options?.leadBulkUserSession === true ? { leadBulkUserSession: true } : {}),
      ...(options?.executionMode ? { executionMode: options.executionMode } : {}),
      ...(options?.resumePlanId ? { resumePlanId: options.resumePlanId } : {}),
    }, options?.resumeToken, handoff ? true : undefined);
    if (!recovery.ok) return blockedResult;
    if (handoff) {
      if (!('message' in recovery) || typeof recovery.message !== 'string' || !recovery.message || !recovery.snapshot) return blockedResult;
      message = recovery.message;
    }
    confirmedRevision = recovery.snapshot?.revision ?? ('revision' in recovery && typeof recovery.revision === 'string' ? recovery.revision : undefined);
    if (recovery.snapshot) {
      const execution = recovery.snapshot.execution;
      customTools = execution.customTools;
      useSdkTools = execution.useSdkTools;
      systemPrompt = execution.systemPrompt;
      agentType = execution.agentType;
      userPhone = execution.userPhone;
      instanceNodeId = execution.instanceNodeId;
      expectedResultsAmount = execution.expectedResultsAmount;
      contextString = execution.contextString;
      toolOverrides = execution.toolOverrides;
      options = { ...options, selectedSkills: execution.selectedSkills as AssistantSkillSelection | undefined,
        approvedImport: execution.approvedImport as { url: string; sha256: string; userId: string } | undefined,
        // The claimed snapshot, not the new request, owns continuation intent.
        modelProfile: execution.modelProfile,
        reasoningEffort: execution.reasoningEffort, askReview: execution.askReview,
        resumePlanId: execution.resumePlanId, executionMode: execution.executionMode, executionRouting: execution.executionRouting, callerSource: execution.callerSource,
        connectorIdHint: execution.connectorIdHint, catalogUserSession: undefined, leadBulkUserSession: undefined };
      recoveryScope.generation = recovery.snapshot.respawnCount;
    }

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
    { scope: recoveryScope },
  );
  context.callerSource = options?.callerSource;
  // A resumed workflow builds a new prompt and can select a different agent. Require
  // a new human turn for private connector reads; a snapshot is not fresh admission.
  context.catalogUserSession = !recovery.snapshot && !instanceNodeId && options?.executionMode === 'direct' &&
    options.callerSource === 'interactive' && options.catalogUserSession === true &&
    await bindDirectPromptAgentStep(recoveryScope, context.connectorAgentId) ? true : undefined;
  context.leadBulkUserSession = options?.leadBulkUserSession;
  if (handoff) context.connectorAgentId = undefined;
  context.connectorIdHint = options?.connectorIdHint;
  context.systemPrompt += privateAskInstruction(context.catalogUserSession === true, context.connectorIdHint);
  const partialHistory = '\nEarlier completed batches are archived. Use confirmed receipts and recheck missing evidence with authorized reads. Never replay an earlier effect.';
  if (recovery.snapshot?.history) context.systemPrompt += partialHistory;
  // This capability is neither serialized into a recovery snapshot nor inherited by a child executor.
  context.planControlSession = !isSilentContinue && !recovery.snapshot && !options?.resumeToken && options?.planControlSession === true &&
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
        recovery.snapshot || isSilentContinue || handoff || options.resumePlanId || options.planControlSession ||
        options.executionMode !== 'direct' || options.callerSource !== 'interactive' || instanceNodeId ||
        context.hasLinkedRequirement || context.executionOptions.requirement_id) return interruptedPause('execution_interrupted');
    context.desktop = options.desktop;
  }
  context.settledRecovery = recovery.snapshot?.settledRecovery;
  context.executionMode = options?.executionMode;
  if (options?.reasoningEffort) context.executionOptions.reasoningEffort = options.reasoningEffort;
  if (options?.askReview) context.askReview = options.askReview;
  context.nodeContinuation = recovery.snapshot?.continuation;
  context.conversationRecoveryOnly = recovery.snapshot?.conversationOnly === true;
  const maintenance = context.pendingCompaction && context.executionRouting && context.executionOptions.ai_model &&
    !recovery.snapshot && !instanceNodeId && !isSilentContinue && options?.callerSource === 'interactive'
    ? { cursorLogId: context.pendingCompaction.cursorLogId, routing: context.executionRouting,
        instanceId, userId, provider: context.executionOptions.provider, model: context.executionOptions.ai_model }
    : undefined;
  const enrolled = new Set<string>();
  const finishConversation = () => enrolled.size && !context.settledRecovery
    ? completeUserMessageStep(userMessageLogId!, recoveryScope!.generation ?? 0, undefined, maintenance, [...enrolled])
    : maintenance
    ? completeUserMessageStep(userMessageLogId!, recoveryScope!.generation ?? 0, undefined, maintenance)
    : completeUserMessageStep(userMessageLogId!, recoveryScope!.generation ?? 0);
  const originalSystemPrompt = context.systemPrompt;
  if (recovery.snapshot?.interruptionContext) {
    // Evidence, not a synthetic tool result or a replacement for the user's intent.
    context.systemPrompt = context.settledRecovery === 'evidence_only' ? recovery.snapshot.interruptionContext
      : `${originalSystemPrompt}\n\n${recovery.snapshot.interruptionContext}`;
  }

  let resumePlanId = options?.resumePlanId; // Compatibility with already-admitted, pinned workflow inputs.
  let controlActionId: string | undefined;
  // A pinned continuation goes directly to the existing fenced plan executor.
  // Never reinterpret a generic recovery/status conversation as a fresh resume.
  if (resumePlanId && (recovery.snapshot || instanceNodeId || context.conversationRecoveryOnly || options?.executionMode !== 'harness')) return interruptedPause('execution_interrupted');
  if(startId){resumePlanId=startId;controlActionId=userMessageLogId;}
  let isDone = Boolean(resumePlanId);
  let finalResult: any = { text: '', output: null, usage: {}, steps: [] };

  // Hydrate short image references only inside the model step.
  const userContent = context.instanceNodeId ? context.initialMessage
    : buildAssistantUserContent(userMessageWithHostScreen(context.initialMessage, !options?.connectorIdHint ? context.hostScreen : undefined), context.imageAssets || []);

  let messages = [{role:'user',content:userContent}];
  // Only this workflow owns the private paired transcript. The shared recovery
  // log receives an opaque operation reference, never file arguments or results.
  const original = messages[0];
  let desktopCheckpoint = [original];
  if (recovery.snapshot) messages = recovery.snapshot.messages as typeof messages;

  let initialTurn = true;

  while (!isDone) {
    context.initialPrivatePreflight = initialTurn && !recovery.snapshot && !context.settledRecovery &&
      context.catalogUserSession && !isSilentContinue && !options?.resumeToken ? true : undefined;
    const beforeTurn = await stoppedAfter(confirmedRevision
      ? beginRecoveryStep(recoveryScope, context.desktop ? desktopCheckpoint : messages, 'turn', confirmedRevision)
      : beginRecoveryStep(recoveryScope, context.desktop ? desktopCheckpoint : messages));
    if (beforeTurn) return beforeTurn;
    // Pin this invocation to its own permit. A saved step replay of an older
    // turn must not inherit the next turn's permit through a mutable object.
    context.recoveryScope = recoveryScope;
    // A native retry re-enters only this step and only with a durable permit.
    // The separate context retry makes a *new* decision for the same user action.
    let stepResult;
    try {
      stepResult = await processInteractiveAssistantTurn({ ...context }, messages);
      // A crash between the database commit and the SDK's step_retrying event
      // can redeliver the step before Retry-After. Sleep in the workflow; the
      // next step may only consume the ORIGINAL permit and ordinal.
      while (stepResult.deferredStepRetry) {
        const { stepId, retryAt, attempt }: { stepId: string; retryAt: number; attempt: number } = stepResult.deferredStepRetry;
        await sleep(new Date(retryAt));
        stepResult = await processInteractiveAssistantTurn({ ...context }, messages, stepId, attempt);
      }
    } catch (error) {
      if (isInsufficientCreditsError(error)) throw error;
      // A failed SDK step may have lost its reply. Never replay its effects on
      // this evidence; at most report from the checkpoint with tools disabled.
      stepResult = { interrupted: true, evidenceOnly: true };
    }
    if (context.desktop && (stepResult.interrupted || stepResult.recoveryUnavailable)) return interruptedPause('execution_interrupted');
    if (stepResult.interrupted || (stepResult.recoveryUnavailable && stepResult.recoveryCode === 'storage_unavailable')) {
      if (context.settledRecovery) return interruptedPause('recovery_exhausted');
      const next = await recoverSettledTurnStep(recoveryScope, stepResult.retryNotBefore, stepResult.evidenceOnly === true);
      if (next.status === 'checkpoint_rejected') return checkpointPause;
      if (next.status === 'paused') return interruptedPause('recovery_exhausted');
      if (next.status !== 'ready') return { ...blockedResult, execution_status: next.status };
      confirmedRevision = next.revision;
      const { turnId: _spent, ...afterRecovery } = recoveryScope;
      context.recoveryScope = recoveryScope = afterRecovery;
      // Commit evidence and the deadline *before* sleeping. The next begin
      // rechecks ownership, cancellation and the deadline before dispatch.
      if (typeof stepResult.retryNotBefore === 'number' && stepResult.retryNotBefore > Date.now()) {
        await sleep(new Date(stepResult.retryNotBefore));
      }
      messages = next.messages as typeof messages;
      context.nodeContinuation = next.continuation;
      context.settledRecovery = next.evidenceOnly ? 'evidence_only' : 'context';
      // A public status response must not inherit a private connector selection
      // or the instructions for executing the original node/plan.
      context.systemPrompt = next.evidenceOnly ? next.interruptionContext : `${originalSystemPrompt}\n\n${next.interruptionContext}`;
      continue;
    }
    initialTurn = false;
    if (stepResult.recoveryUnavailable) {
      if (stepResult.recoveryCode === 'private_context_unavailable') {
        const result = await interruptedPause('context_unavailable');
        return result.execution_status === 'paused' ? { ...result, code: 'ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE' } : result;
      }
      if (stepResult.recoveryCode === 'provider_unavailable') return interruptedPause('provider_unavailable');
      // Do not terminalize an interrupted action or save a fabricated completed
      // turn. Eligible conversations remain available to the fenced stale cron;
      // node/plan recovery, cancellation and ownership restrictions still apply.
      return { ...blockedResult, code: 'ASSISTANT_RECOVERY_UNAVAILABLE' };
    }
    if (stepResult.creditExhausted) {
      if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
      const notice = await pauseForCredits(userMessageLogId);
      return { instance_id: instanceId, success: false, execution_status: 'paused',
        code: 'INSUFFICIENT_CREDITS', next_credit_reset_at: notice.nextResetAt,
        message: notice.message, instance_node_id: instanceNodeId };
    }
    
    if (stepResult.proposal) {
      const session = context.desktop;
      if (!session || !recoveryScope.turnId) return interruptedPause('execution_interrupted');
      const hook = createHook<string>();
      try {
        if (await hook.getConflict()) return interruptedPause('execution_interrupted');
        const {deadline,operation} = await publishDesktop(session,userMessageLogId,recoveryScope.turnId,stepResult.proposal,hook.token);
        await Promise.race([Promise.resolve(hook),sleep(new Date(deadline))]);
        const stored = await collectDesktop(userMessageLogId,session.revision,operation);
        if (!stored || stored.receipt.status !== 'ok' || !await guardRecoveryStep(recoveryScope)) {
          return interruptedPause('execution_interrupted');
        }
        stepResult.messages.push({role:'tool',tool_call_id:stepResult.proposal.call,content:JSON.stringify(stored.receipt)});
        desktopCheckpoint = [original,{role:'assistant',content:`Desktop receipt: ${operation}`}];
        context.desktop = {...session,revision:session.revision+1,challenge:stored.next};
      } catch { return interruptedPause('execution_interrupted'); }
      finally { hook.dispose(); }
    }
    isDone = stepResult.isDone && Boolean(stepResult.text?.trim());
    const startingPlan = context.planControlSession && !context.settledRecovery &&
      typeof stepResult.requestedPlanId === 'string';
    // Reject malformed/recycled nonterminal work before replacing the prior
    // evidence. A pause preserves in-flight observations for reconciliation.
    if (!isDone && !startingPlan && context.settledRecovery !== 'evidence_only' &&
        stepResult.resumable !== false && (stepResult.planContextOverflow ||
          !(stepResult.reviewContinued === true && context.askReview && advancedReview(messages,stepResult.messages)) &&
          !advancedConversation(messages, stepResult.messages))) {
      finalResult = stepResult;
      break;
    }
    messages = stepResult.messages;
    context.nodeContinuation = stepResult.continuation;
    const afterTurn = await stoppedAfter(checkpointRecoveryStep(recoveryScope, context.desktop ? desktopCheckpoint : messages, stepResult.continuation));
    if (afterTurn) return afterTurn;
    if (confirmedWindow) {
      messages = confirmedWindow as typeof messages;
      confirmedWindow = undefined;
      if (!context.systemPrompt.endsWith(partialHistory)) context.systemPrompt += partialHistory;
    }
    const { turnId: _spent, ...afterCheckpoint } = recoveryScope;
    context.recoveryScope = recoveryScope = afterCheckpoint;
    if (context.planControlSession && Array.isArray(stepResult.enrolledPlanIds)) {
      for (const id of stepResult.enrolledPlanIds) enrolled.add(id);
    }
    if (isDone && stepResult.executionStatus === 'conversation_completed' && context.catalogUserSession && options?.executionMode === 'direct') {
      if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
      await finishConversation();
      return { instance_id: instanceId, execution_status: 'conversation_completed', managed_work_resumed: false,
        assistant_response: stepResult.text, usage: stepResult.usage };
    }
    if (context.settledRecovery === 'evidence_only') {
      // A delivered account of the evidence is not completion of a node,
      // publication, private operation, or plan. Never fall through to one.
      if (!isDone) return interruptedPause('recovery_exhausted');
      await pauseUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0);
      return { ...blockedResult, execution_status: 'paused', code: 'ASSISTANT_EVIDENCE_DELIVERED',
        message: 'The assistant reported the available results. Completion of the interrupted operation is unconfirmed.',
        assistant_response: stepResult.text, usage: stepResult.usage };
    }
    
    // Update final result
    finalResult = stepResult;
    // Host signal, not assistant prose or a serialized tool message. The exact
    // database receipt is independently re-authorized before work can start.
    if (startingPlan) {
      resumePlanId = stepResult.requestedPlanId;
      controlActionId = userMessageLogId;
      break;
    }
    if (!isDone && stepResult.resumable === false) break;
  }

  // Check for stall/exhaustion before plan execution
  if (!resumePlanId && isIncompleteTurn(finalResult)) {
    if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
    if (recoveryScope.turnId) await pauseUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0, recoveryScope.turnId);
    else await pauseUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0);
    return { ...blockedResult, execution_status: 'exhausted',
      message: 'Execution paused without a safe continuation. Check the last confirmed results before retrying.' };
  }
  // A direct/status/node conversation must not adopt an unrelated plan.
  const inspectPlan = !instanceNodeId && !context.conversationRecoveryOnly && options?.executionMode !== 'direct';
  // If there is no lookup, go straight to the generation guard before completion.
  if ((inspectPlan || resumePlanId) && !await guardRecoveryStep(recoveryScope)) return blockedResult;
  const activePlan = resumePlanId ? await getContinuedPlanStep(instanceId, siteId, userId, resumePlanId, controlActionId)
    : inspectPlan ? await getActiveInstancePlan(instanceId, siteId) : null;
  if (resumePlanId && !activePlan) {
    if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
    await pauseUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0);
    return { ...blockedResult, execution_status: 'paused', code: 'PLAN_CONTINUATION_UNAVAILABLE' };
  }
  // The initial context predates tool-created requirements. Only inspect here
  // for ordinary conversation plans; node/recovery-only execution stays isolated.
  const ownership = activePlan && !context.conversationRecoveryOnly && !instanceNodeId
    ? await getAssistantPlanOwnershipStep(context, activePlan) : null;
  if (ownership?.state === 'unavailable' || (resumePlanId && ownership?.state !== 'standalone')) {
    if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
    await pauseUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0);
    return { instance_id: instanceId, success: false, execution_status: 'paused',
      code: 'PLAN_OWNERSHIP_UNAVAILABLE', managed_work_resumed: false,
      message: 'Plan ownership could not be confirmed; the plan was preserved without execution or cancellation',
      instance_node_id: instanceNodeId };
  }
  
  if (activePlan && ownership?.state === 'standalone' && !instanceNodeId) {
    console.log(`[Workflow] Found active plan: ${activePlan.title} (${activePlan.id})`);
    
    // Filter steps that need execution
    const stepsToExecute = activePlan.steps
      .sort((a: any, b: any) => a.order - b.order)
      .filter((step: any) => step.status === 'pending' || step.status === 'in_progress');

    if (stepsToExecute.length > 0) {
      console.log(`[Workflow] Executing ${stepsToExecute.length} steps from plan`);
      
      const lock = await acquirePlanExecutionLockStep(activePlan.id);
      if (lock.state !== 'acquired') {
        console.log(`[Workflow] Could not acquire execution lock for plan ${activePlan.id}: ${lock.state}`);
        if (userMessageLogId) await pauseUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0);
        if (controlActionId) return { ...blockedResult, execution_status: 'paused', code: 'PLAN_START_NOT_CONFIRMED',
          message: 'A start was requested, but no plan step was confirmed.' };
        return {
          instance_id: instanceId,
          status: context.instance.status,
          success: false,
          message: `Plan execution skipped because the lock is ${lock.state}`,
        };
      }
      
      try {
        // Plan steps own their continuation; the generic cron must not replay
        // the preceding assistant conversation while a plan performs effects.
        const beforePlan = await stoppedAfter(confirmedRevision
          ? beginRecoveryStep(recoveryScope, undefined, 'plan', confirmedRevision)
          : beginRecoveryStep(recoveryScope, undefined, 'plan'));
        if (beforePlan) return beforePlan;
        for (const step of stepsToExecute) {
          // Each invocation rechecks its authority and consumes one saved turn.
          // A checkpoint is a continuation of this step, not its completion.
          let stepResult;
          do {
            stepResult = await executePlanStep(context, activePlan, step, controlActionId, lock.token);
          } while (stepResult.executionStatus === 'checkpointed' && stepResult.isDone === false);
          if (stepResult.executionStatus === 'deferred') {
            if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
            if (stepResult.ownership?.state !== 'managed') {
              await pauseUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0);
              return { instance_id: instanceId, success: false, execution_status: 'paused',
                code: 'PLAN_OWNERSHIP_UNAVAILABLE', managed_work_resumed: false,
                message: 'Plan ownership changed or is unavailable; no plan effects were performed' };
            }
            await completeUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0);
            return { instance_id: instanceId, execution_status: stepResult.ownership.runnable
                ? 'awaiting_requirement_runner' : 'conversation_completed',
              managed_work_resumed: false, requirement_id: stepResult.ownership.requirementId,
              message: 'Conversation completed; the requirement runner retains plan ownership',
              assistant_response: finalResult.text, output: finalResult.output, usage: finalResult.usage };
          }
          if (stepResult.executionStatus === 'cancelled' || stepResult.executionStatus === 'needs_input' ||
              stepResult.executionStatus === 'failed' || stepResult.executionStatus === 'progress_report') {
            // The worker already saved the plan outcome. Settle only the conversation.
            if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
            await completeUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0,
              stepResult.executionStatus === 'needs_input' ? activePlan.id : undefined);
            return { instance_id: instanceId, success: false, execution_status: stepResult.executionStatus,
              assistant_response: stepResult.text, plan_id: activePlan.id,
              plan_step_id: stepResult.executionStatus === 'cancelled' ? step.id : stepResult.resumeFromStepId,
              usage: stepResult.usage, resumable: stepResult.executionStatus === 'needs_input' || stepResult.executionStatus === 'progress_report' };
          }
          if (isPlanCreditStop(stepResult)) {
            if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
            const notice = await pauseForCredits(userMessageLogId);
            return { instance_id: instanceId, success: false, execution_status: 'paused',
              code: 'INSUFFICIENT_CREDITS', next_credit_reset_at: notice.nextResetAt,
              message: notice.message, instance_node_id: instanceNodeId };
          }
          
          if (stepResult.executionStatus !== 'completed' || stepResult.isDone !== true) {
            // A lost receipt, legacy exhaustion or unknown result is not
            // permission to run a dependent step or announce plan completion.
            if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
            await pauseUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0);
            return { instance_id: instanceId, success: false, execution_status: 'paused',
              code: stepResult.executionStatus === 'context_overflow' ? 'PLAN_CONTEXT_OVERFLOW'
                : stepResult.executionStatus === 'cancellation_denied' ? 'PLAN_CANCELLATION_DENIED' : 'PLAN_RECONCILIATION_REQUIRED',
              plan_id: activePlan.id, plan_step_id: step.id, resumable: false };
          }
          finalResult = stepResult;
        }
      } finally {
        await releasePlanExecutionLockStep(activePlan.id, lock.token);
      }
      
      if (userMessageLogId) {
        if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
        await completeUserMessageStep(userMessageLogId, recoveryScope.generation ?? 0);
      }
      return {
        instance_id: instanceId,
        status: context.instance.status,
        message: 'Plan execution completed successfully',
        assistant_response: finalResult.text, // Last step response
        output: finalResult.output,
        usage: finalResult.usage,
        plan_id: activePlan.id,
        instance_node_id: instanceNodeId,
      };
    }
  }

    if (userMessageLogId) {
      if (!await guardRecoveryStep(recoveryScope)) return blockedResult;
      await finishConversation();
    }
  return {
    instance_id: instanceId,
    status: context.instance.status,
    message: context.conversationRecoveryOnly ? 'Conversation completed; managed work was not resumed' : 'Execution completed successfully',
    ...(context.conversationRecoveryOnly ? { execution_status: 'conversation_completed', managed_work_resumed: false } : {}),
    ...(ownership?.state === 'managed' ? {
      execution_status: ownership.runnable ? 'awaiting_requirement_runner' : 'conversation_completed',
      managed_work_resumed: false, requirement_id: ownership.requirementId,
      message: 'Conversation completed; the requirement runner retains plan ownership',
    } : {}),
    assistant_response: finalResult.text,
    output: finalResult.output,
    usage: finalResult.usage,
    instance_node_id: instanceNodeId,
  };
  } catch (error: any) {
    if (error === checkpointUnconfirmed) throw error;
    // A late failure from the abandoned generation must not stop its continuation.
    if (recoveryScope && !await guardRecoveryStep(recoveryScope)) return blockedResult;
    if (error?.name === 'RecoveryError') return blockedResult;
    if (isInsufficientCreditsError(error) && userMessageLogId) {
      const notice = await pauseForCredits(userMessageLogId);
      return { instance_id: instanceId, success: false, execution_status: 'paused',
        code: 'INSUFFICIENT_CREDITS', next_credit_reset_at: notice.nextResetAt,
        message: notice.message, instance_node_id: instanceNodeId };
    }
    // Outside the model step, a setup/finalization failure is not permission
    // to restart a plan, reopen private access, or advertise a manual retry.
    console.warn(`[Workflow] Assistant execution interrupted for instance ${instanceId}`);
    if (!recoveryScope) throw new Error('Assistant turn storage unavailable');
    return interruptedPause('execution_interrupted');
  }
}
