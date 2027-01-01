import { after } from 'next/server';
import type { Step } from '@/lib/custom-automation/executor/types';
import { modelIdSchema } from '@/lib/integrations/openrouter/catalog';
import type { RequestCatalog } from './request-catalog';
import type { ObjectiveOutcome, Receipt as OperationReceipt } from './ask-objective';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import { executeAssistantStep } from '@/lib/services/robot-instance/assistant-executor';
import { InstanceContextManager } from '@/lib/services/robot-instance/InstanceContextManager';
import { estimateInputBreakdown, measureContextBreakdown, type ContextUsage, type InputTokenBreakdown } from '@/lib/services/robot-instance/instance-context-budget';
import { capturePlanTurnCursor, hasFreshPlanTurn } from '@/lib/services/robot-instance/plan-turn-progress';
import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { withCustomerOperation } from '@/lib/services/ai/customer-routing';
import { isInsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import type { ResourceReceipt as Receipt, ResourceVision } from '@/lib/tools/resource-context';
import { errorCodes, fail, ScreenError, stopAfterResourceFailure, uncertainResourceEffect, type Code } from '@/lib/tools/resource-errors';
import { validateAssistantInferenceAdmission, withAssistantRouting } from './execution-routing';
import type { AssistantContext } from './types';

// Keep the callback independent of the live transcript, tool results and request grants.
// Timestamp the measurement before deferral so a late write cannot replace a newer turn.
function scheduleContextUsage(instanceId: string, siteId: string, usage: ContextUsage) {
  after(async () => {
    try {
      await new InstanceContextManager(instanceId, siteId).recordUsage(usage);
    } catch {
      console.warn('[InstanceContext] Live usage write unavailable');
    }
  });
}

export type RequestStage = 'discovery' | 'inference' | 'read' | 'audio' | 'write' | 'verification';
export type RequestTurn = {
  context: AssistantContext;
  adapter?: import('@/lib/tools/resource-binding').ResourceRegistration;
  messages: any[];
  tools(): Promise<RoutedTool[]>;
  receipt(): Promise<Receipt | undefined>;
  onVerified?(receipt: Receipt): void;
  checkpoint?(messages: any[]): Promise<'continue' | 'released'>;
  currentScope?(): NonNullable<AssistantContext['recoveryScope']>;
  assertActive(): Promise<unknown>;
  signal: AbortSignal;
  vision?: ResourceVision;
  validateCompletion?(): void;
  ordinary?: RequestCatalog;
  recordTool?: (call:Parameters<AssistantExecutionBoundary['executeTool']>[0],result:unknown,elapsed:number) => Promise<void>;
  stage?(value: RequestStage): void;
};

// A live grant never crosses a durable step. Closed public batches may hand
// ownership to the original admitted workflow at the checkpoint boundary.
export async function runRequestAssistant(input: RequestTurn): Promise<{text:string; objectiveOutcome?:ObjectiveOutcome; receipt?:Receipt; continuation?:any[]; released?:true}> {
  const { context, signal, stage } = input;
  const { site_id, instance_id, ai_model } = context.executionOptions;
  const routing = context.executionRouting;
  const operation = context.recoveryScope?.userMessageLogId ?? crypto.randomUUID();
  const active = async () => { signal.throwIfAborted(); await input.assertActive(); signal.throwIfAborted(); };
  const ordinary=input.ordinary;
  // Never downgrade an admitted live request to a general-purpose router:
  // even a rejected target could otherwise enter recovery with its arguments.
  if (ordinary?.needsVerification() && !ordinary.tools.some(t=>t.name==='tools' && typeof t.requestLocal==='function')) fail('forbidden');
  let first = true;
  let released = false;
  let cursor: ReturnType<typeof capturePlanTurnCursor> | undefined;
  let fatal: ScreenError | undefined;
  let saved: Receipt | undefined;
  const receipts=new Map<string,OperationReceipt>();
  // The router resolves tools on demand. Do not inspect a resource on
  // unrelated turns. Revalidate before reusing restricted data or a pinned target.
  async function refresh(): Promise<RoutedTool[]> {
    stage?.('discovery');
    await active();
    const tools = await input.tools();
    if (!ordinary && (tools.length !== 1 || tools[0].name !== 'tools')) fail('forbidden');
    return tools;
  }
  let definitions = ordinary && !ordinary.needsVerification() ? [] : await refresh();
  let refreshScreen = false;
  // Live Ask cannot use shared transcript hooks. Retain only counts for the
  // last fitted provider request, never references to its messages or tools.
  let breakdown: InputTokenBreakdown | undefined;
  const boundary: AssistantExecutionBoundary = {
    signal, singleProviderAttempt: true,
    requestContext: {
      signal, settled: () => Boolean(released || fatal || ordinary?.settled()),
      async prepare(messages) {
        if (ordinary && input.checkpoint && !ordinary.hasResource()) cursor = capturePlanTurnCursor(messages);
        if (!first) {
          if (!ordinary || ordinary.needsVerification()) definitions = await refresh();
          else await active();
          refreshScreen = false;
          if (routing && !await validateAssistantInferenceAdmission(site_id,routing)) fail('insufficient_credits');
        }
        first = false;
        stage?.('inference');
        const view=ordinary?.prepare(messages) ?? messages;
        if (input.vision && routing && ai_model && (!ordinary || ordinary.canUseMedia())) {
          const visual=await input.vision(routing, ai_model, view);
          if(visual)return visual;
        }
        if(view!==messages)return view;
      },
    },
    async beforeModel({ system, messages, tools }) {
      await active();
      if (!ordinary) return;
      try {
        breakdown = estimateInputBreakdown(system, messages, tools);
      } catch {
        breakdown = undefined;
        console.warn('[InstanceContext] Live input measurement unavailable');
      }
    },
    onModelMessage: async message => {
      signal.throwIfAborted();
      ordinary?.observeBatch(message);
    },
    async afterTurn(messages) {
      signal.throwIfAborted();
      ordinary?.finishBatch();
      if (!cursor || !input.checkpoint || !ordinary || ordinary.liveOnly() || ordinary.settled() || fatal) return;
      const last = messages.findLast(row => row?.role === 'assistant');
      if (!last?.tool_calls?.length) return;
      if (!hasFreshPlanTurn(cursor, messages)) throw Error('Invalid live batch');
      released = await input.checkpoint(messages) === 'released';
    },
    async executeTool(call, execute) {
      await active();
      if (fatal) return {success:false, executed:false, code:'TURN_SETTLED'};
      if (refreshScreen) { definitions = await refresh(); refreshScreen = false; }
      if(ordinary && !ordinary.delegatedCall(call))return ordinary.dispatch(call,execute);
      const name = call.args?.action === 'call' ? call.args.name : undefined;
      const operation = (ordinary?.tools.find(tool => tool.name === call.name) ?? definitions[0])?.requestOperation?.(call.args);
      if (ordinary && name && !operation) return {success:false,executed:false,effectStarted:false,code:'TOOL_SCREEN_ACCESS_DENIED'};
      const write = operation === 'write';
      const audio = operation === 'audio';
      stage?.(write || operation==='asset' ? 'write' : audio ? 'audio' : name ? 'read' : 'discovery');
      const result = await execute();
      const code = result?.result?.error?.code ?? result?.error?.code ?? result?.code;
      if (operation && name) {
        const ok=result?.success===true && result?.result?.ok===true && !result.result.output?.unconfirmed?.length;
        receipts.set(call.id,{tool:name,action:'call',effect:operation,ids:[],preview:false,
          confirmed:ok && !write, ...(!ok && {blocked:true})});
      }
      // A scoped denial before dispatch exposes no result. It neither grants
      // access nor cancels the independent calls already in this batch.
      const rejected = (code === 'TOOL_SCREEN_ACCESS_DENIED' || code === 'TOOL_SCREEN_ACCESS_UNAVAILABLE' ||
        code === 'TOOL_NOT_IN_CURRENT_CONTEXT') && result?.executed === false &&
        (result.effectStarted === false || result.error?.effectStarted === false);
      const deniedRead = operation === 'read' && result?.result?.ok === false && code === 'forbidden';
      if (ordinary && (rejected || deniedRead)) return result;
      // The legacy screen-only router captures its definitions. Ordinary tools
      // resolve the current schema on every dispatch, including batch siblings.
      refreshScreen = !ordinary && !!name;
      if (name) ordinary?.restrictResult();
      if (result?.success === false || result?.result?.ok === false) {
        const typed = typeof code === 'string' && Object.hasOwn(errorCodes,code) ? code as Code : 'invalid_input';
        const copyObservation = operation === 'asset' && typed === 'asset_prepare_unconfirmed';
        if (!copyObservation && (stopAfterResourceFailure(typed, write) || code === 'TOOL_SCREEN_ACCESS_DENIED')) {
          fatal = new ScreenError(code === 'TOOL_SCREEN_ACCESS_DENIED' ? 'forbidden' : typed,
            typed === 'version_conflict' ? result?.result?.error?.current_version : undefined);
        }
      } else if (write) {
        stage?.('verification');
        try { saved = await input.receipt(); } catch { fatal = new ScreenError('unknown_outcome'); }
        if (!saved) fatal = new ScreenError('unknown_outcome');
        else {
          input.onVerified?.(saved);
          const fact=input.adapter?.evidence?.(saved,call.args.args);
          if(fact)receipts.set(call.id,{tool:name,effect:operation,...fact});
        }
      }
      return result;
    },
  };
  // The live executor suppresses raw onStep logging (including for mixed native
  // batches). Record only the host projection, after any effect verification.
  const record = input.recordTool;
  if (record) {
    const dispatch = boundary.executeTool;
    boundary.executeTool = async (call, execute) => {
      const started = Date.now();
      let result;
      try {
        result = await dispatch(call, execute);
      } catch (error) {
        await record(call, undefined, Date.now() - started).catch(() => {});
        throw error;
      }
      const code = result?.result?.error?.code ?? result?.error?.code ?? result?.code;
      const uncertain = (fatal && uncertainResourceEffect(fatal.code)) || uncertainResourceEffect(code) || code === 'TOOL_OUTCOME_UNKNOWN' ||
        result?.result?.output?.unconfirmed?.length > 0;
      await record(call, uncertain ? undefined : result, Date.now() - started);
      return result;
    };
  }
  return withAssistantRouting(site_id, routing, async () => {
    const tools=ordinary?.tools ?? [{...definitions[0],execute:(args:unknown) => definitions[0].execute(args)}];
    stage?.('inference');
    const run = (messages:any[] = input.messages) =>
      executeAssistantStep(messages, context.instance, {
        ...context.executionOptions, system_prompt: context.systemPrompt, custom_tools: tools,
        ownerConnectorContext: true, privateAssetsHydrated: true, use_sdk_tools: false,
        ...(ordinary && {conversationContextView:true as const}),
        executionBoundary: boundary,
      });
    const execute = (messages?:any[]) => (ordinary ? run(messages) : withCustomerOperation(`assistant-turn:${instance_id}:${operation}`, run, {durableBoundary:true})).catch(error => {
        if (isInsufficientCreditsError(error)) fail('insufficient_credits');
        if (fatal) throw fatal;
        if (error instanceof ScreenError) throw error;
        if (error instanceof Error && error.name === 'OpenRouterBillingError') fail('inference_billing_unconfirmed');
        fail('unknown_outcome');
      });
    let result = await execute();
    let objectiveOutcome:ObjectiveOutcome|undefined;
    if (context.askReview && ordinary) {
      const {reviewCandidate}=await import('./ask-review');
      const {pendingReview}=await import('./ask-objective');
      while (!fatal && !released && !ordinary.settled() && result.isDone && result.text?.trim()) {
        await active();
        const local=ordinary.liveOnly();
        const checkpoint=input.checkpoint;
        if(!local && !checkpoint)fail('unavailable');
        const assess = (rows:any[]) => reviewCandidate({...context,recoveryScope:input.currentScope?.() ?? context.recoveryScope},rows,signal,
          local ? {receipts,authorize:async()=>{if(ordinary.needsVerification())await refresh();else await active();}} : undefined);
        let reviewed=await assess(result.messages);
        if (pendingReview(reviewed.messages)) {
          if(local)fail('unavailable');
          if (await checkpoint!(reviewed.messages)==='released') return {text:'',released:true};
          reviewed=await assess(reviewed.messages);
        }
        if (reviewed.isDone) { objectiveOutcome=reviewed.objectiveOutcome;result={...result,...reviewed};break; }
        if (!local && await checkpoint!(reviewed.messages)==='released') return {text:'',released:true};
        result=await execute(reviewed.messages);
      }
    }
    if (fatal) throw fatal;
    if (released) return { text: '', released: true };
    await active();
    if (ordinary?.settled())return {text:'',continuation:result.messages};
    if (!result.isDone || !result.text?.trim()) fail(saved?'unknown_outcome':'unavailable');
    stage?.('verification');
    const needsReceipt = !ordinary || (ordinary.hasResource() && ordinary.needsVerification());
    let receipt: Receipt | undefined;
    if (needsReceipt) {
      receipt = await input.receipt();
      await active();
      if (!receipt) input.validateCompletion?.();
      if (saved && (!receipt || JSON.stringify(saved) !== JSON.stringify(receipt))) fail('unknown_outcome');
    }
    // Only the accepted answer's last generation describes the current window.
    // The aggregate counts overlapping inputs repeatedly across tool calls.
    const last: Step | undefined = result.steps?.at(-1);
    if (ordinary && breakdown && last) {
      try {
        const model = modelIdSchema.safeParse(last.model).data ?? ai_model;
        const tokens = last.usage;
        if (model) scheduleContextUsage(instance_id, site_id, measureContextBreakdown(breakdown, {
          provider: 'openrouter', model,
          providerInputTokens: tokens && Number.isSafeInteger(tokens.promptTokens) && tokens.promptTokens > 0
            ? tokens.promptTokens : undefined,
          providerOutputTokens: tokens?.completionTokensReported ? tokens.completionTokens : null,
        }));
      } catch {
        console.warn('[InstanceContext] Live usage unavailable');
      }
    }
    if(ordinary && !ordinary.hasResource())return {text:result.text,objectiveOutcome,continuation:result.messages};
    const text=result.text.trim().slice(0,16000);
    return {text,objectiveOutcome,...(receipt && {receipt})};
  });
}
