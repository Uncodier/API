import type { RequestCatalog } from './request-catalog';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import { executeAssistantStep } from '@/lib/services/robot-instance/assistant-executor';
import { capturePlanTurnCursor, hasFreshPlanTurn } from '@/lib/services/robot-instance/plan-turn-progress';
import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import { withCustomerOperation } from '@/lib/services/ai/customer-routing';
import { isInsufficientCreditsError } from '@/lib/services/billing/credit-exhaustion-message';
import { privateVisualMessages, type CanvasVisionSource } from '@/lib/canvas/assistant/media-vision';
import { errorCodes, fail, ScreenError, type Code, type Receipt } from '@/lib/canvas/assistant/contract';
import { validateAssistantInferenceAdmission, withAssistantRouting } from './execution-routing';
import type { AssistantContext } from './types';

export type RequestStage = 'discovery' | 'inference' | 'read' | 'audio' | 'write' | 'verification';
export type RequestTurn = {
  context: AssistantContext;
  messages: any[];
  tools(): Promise<RoutedTool[]>;
  receipt(): Promise<Receipt | undefined>;
  onVerified?(receipt: Receipt): void;
  checkpoint?(messages: any[]): Promise<'continue' | 'released'>;
  assertActive(): Promise<unknown>;
  signal: AbortSignal;
  vision?: CanvasVisionSource;
  ordinary?: RequestCatalog;
  stage?(value: RequestStage): void;
};

// A live grant never crosses a durable step. Closed public batches may hand
// ownership to the original admitted workflow at the checkpoint boundary.
export async function runRequestAssistant(input: RequestTurn): Promise<{text:string; receipt?:Receipt; continuation?:any[]; released?:true}> {
  const { context, signal, stage } = input;
  const { site_id, instance_id, ai_model } = context.executionOptions;
  const routing = context.executionRouting;
  const operation = context.recoveryScope?.userMessageLogId ?? crypto.randomUUID();
  const active = async () => { signal.throwIfAborted(); await input.assertActive(); signal.throwIfAborted(); };
  const ordinary=input.ordinary;
  // Never downgrade an admitted live request to a general-purpose router:
  // even a rejected target could otherwise enter recovery with its arguments.
  if (ordinary && !ordinary.tools.some(t=>t.name==='tools' && typeof t.requestLocal==='function')) fail('forbidden');
  let first = true;
  let released = false;
  let cursor: ReturnType<typeof capturePlanTurnCursor> | undefined;
  let staged = false;
  let lastFailure: string | undefined;
  let fatal: ScreenError | undefined;
  let saved: Receipt | undefined;
  // The router resolves tools on demand. Do not inspect a private resource on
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
  const boundary: AssistantExecutionBoundary = {
    signal, singleProviderAttempt: true,
    requestContext: {
      // A resource receipt is not the conversation's terminal decision. Only
      // the legacy single-resource host delivers that receipt as its output.
      signal, settled: () => Boolean(released || (saved && !ordinary) || fatal || ordinary?.settled()),
      async prepare(messages) {
        if (ordinary && input.checkpoint && !ordinary.privateDocument()) cursor = capturePlanTurnCursor(messages);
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
          const visual=await privateVisualMessages(input.vision, routing, ai_model, view);
          if(visual)return visual;
        }
        if(view!==messages)return view;
      },
    },
    beforeModel: active, onModelMessage: async () => signal.throwIfAborted(),
    async afterTurn(messages) {
      signal.throwIfAborted();
      if (!cursor || !input.checkpoint || !ordinary || ordinary.liveOnly() || ordinary.settled() || fatal) return;
      const last = messages.findLast(row => row?.role === 'assistant');
      if (!last?.tool_calls?.length) return;
      if (!hasFreshPlanTurn(cursor, messages)) throw Error('Invalid live batch');
      released = await input.checkpoint(messages) === 'released';
    },
    async executeTool(call, execute) {
      await active();
      if (fatal || (saved && !ordinary)) return {success:false, executed:false, code:'TURN_SETTLED'};
      if (refreshScreen) { definitions = await refresh(); refreshScreen = false; }
      if(ordinary && !ordinary.delegatedCall(call))return ordinary.dispatch(call,execute);
      const name = call.args?.action === 'call' ? call.args.name : undefined;
      const operation = (ordinary?.tools.find(tool => tool.name === call.name) ?? definitions[0])?.requestOperation?.(call.args);
      if (ordinary && name && !operation) return {success:false,executed:false,effectStarted:false,code:'TOOL_SCREEN_ACCESS_DENIED'};
      const write = operation === 'write';
      const audio = operation === 'audio';
      if(saved && name && operation !== 'read')return {success:false,executed:false,effectStarted:false,code:'EFFECT_ALREADY_SETTLED'};
      stage?.(write ? 'write' : audio ? 'audio' : name ? 'read' : 'discovery');
      const result = await execute();
      const code = result?.result?.error?.code ?? result?.error?.code ?? result?.code;
      // A scoped denial before dispatch exposes no result. It neither grants
      // access nor cancels the independent calls already in this batch.
      const rejected = (code === 'TOOL_SCREEN_ACCESS_DENIED' || code === 'TOOL_SCREEN_ACCESS_UNAVAILABLE') && result?.executed === false &&
        (result.effectStarted === false || result.error?.effectStarted === false);
      const deniedRead = operation === 'read' && result?.result?.ok === false && code === 'forbidden';
      if (ordinary && (rejected || deniedRead)) return result;
      // The legacy screen-only router captures its definitions. Ordinary tools
      // resolve the current schema on every dispatch, including batch siblings.
      refreshScreen = !ordinary && !!name;
      if (name) ordinary?.restrictResult();
      if (result?.success === false || result?.result?.ok === false) {
        const failure = JSON.stringify([call.args?.action,name,call.args?.args,code]);
        const typed = typeof code === 'string' && Object.hasOwn(errorCodes,code) ? code as Code : 'invalid_input';
        if (failure === lastFailure || ['unknown_outcome','version_conflict','stale_selection','transcription_unconfirmed','speech_retry_unverified','unavailable',
          'operation_mismatch','forbidden','unauthorized','insufficient_credits','timing_unavailable'].includes(typed) ||
          code === 'TOOL_SCREEN_ACCESS_DENIED' || (write && typed !== 'invalid_input')) {
          fatal = new ScreenError(code === 'TOOL_SCREEN_ACCESS_DENIED' ? 'forbidden' : typed,
            typed === 'version_conflict' ? result?.result?.error?.current_version : undefined);
        }
        lastFailure = failure;
      } else {
        lastFailure = undefined;
        if (audio && result?.result?.output?.items) staged = true;
        if (write) {
          stage?.('verification');
          try { saved = await input.receipt(); } catch { fatal = new ScreenError('unknown_outcome'); }
          if (!saved) fatal = new ScreenError('unknown_outcome');
          else input.onVerified?.(saved);
        }
      }
      return result;
    },
  };
  return withAssistantRouting(site_id, routing, async () => {
    const tools=ordinary?.tools ?? [{...definitions[0],execute:(args:unknown) => definitions[0].execute(args)}];
    stage?.('inference');
    const run = () =>
      executeAssistantStep(input.messages, context.instance, {
        ...context.executionOptions, system_prompt: context.systemPrompt, custom_tools: tools,
        ownerConnectorContext: true, privateAssetsHydrated: true, use_sdk_tools: false,
        ...(ordinary && {conversationContextView:true as const}),
        executionBoundary: boundary,
      });
    const result = await (ordinary ? run() : withCustomerOperation(`assistant-turn:${instance_id}:${operation}`, run, {durableBoundary:true})).catch(error => {
        if (isInsufficientCreditsError(error)) fail('insufficient_credits');
        if (fatal) throw fatal;
        if (error instanceof ScreenError) throw error;
        fail('unknown_outcome');
      });
    if (fatal) throw fatal;
    if (released) return { text: '', released: true };
    await active();
    if (saved && !ordinary) return {text:'',receipt:saved};
    if (ordinary?.settled())return {text:'',continuation:result.messages};
    if (!result.isDone || !result.text?.trim()) fail(saved?'unknown_outcome':'unavailable');
    stage?.('verification');
    if(ordinary && !ordinary.privateDocument())return {text:result.text,continuation:result.messages};
    if (ordinary && !ordinary.needsVerification()) return { text: result.text.trim().slice(0,16000) };
    const receipt = await input.receipt();
    await active();
    if (staged && !receipt) {
      stage?.('write');
      fail('captions_not_saved');
    }
    if(saved && (!receipt || JSON.stringify(saved)!==JSON.stringify(receipt)))fail('unknown_outcome');
    const text=result.text.trim().slice(0,16000);
    return receipt ? {text: ordinary ? text : '', receipt} : {text};
  });
}
