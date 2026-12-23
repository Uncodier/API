import type { RequestCatalog } from './request-catalog';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import { executeAssistantStep } from '@/lib/services/robot-instance/assistant-executor';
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
  assertActive(): Promise<unknown>;
  signal: AbortSignal;
  vision?: CanvasVisionSource;
  ordinary?: RequestCatalog;
  stage?(value: RequestStage): void;
};

// Alternative transport for the ordinary Assistant: start here, never after another
// executor. The request owns all continuations; no private message crosses a step.
export async function runRequestAssistant(input: RequestTurn): Promise<{text:string; receipt?:Receipt; continuation?:any[]}> {
  const { context, signal, stage } = input;
  const { site_id, instance_id, ai_model } = context.executionOptions;
  const routing = context.executionRouting;
  const operation = context.recoveryScope?.userMessageLogId ?? crypto.randomUUID();
  const active = async () => { signal.throwIfAborted(); await input.assertActive(); signal.throwIfAborted(); };
  const ordinary=input.ordinary;
  let first = true;
  let staged = false;
  let lastFailure: string | undefined;
  let fatal: ScreenError | undefined;
  let saved: Receipt | undefined;
  // Keep the outer router stable; the admissible operations and their schemas
  // (especially apply_captions) change as this same turn progresses.
  async function refresh(): Promise<RoutedTool> {
    stage?.('discovery');
    await active();
    const tools = await input.tools().catch(error=>{
      signal.throwIfAborted();
      if(!ordinary || ordinary.privateDocument())throw error;
      // A denied workspace document catalog must not disable unrelated Ask.
      return [{name:'tools',description:'',parameters:{},execute:async()=>({success:false,code:'TOOL_SCREEN_ACCESS_DENIED'})}];
    });
    if (tools.length !== 1 || tools[0].name !== 'tools') fail('forbidden');
    return tools[0];
  }
  let router = await refresh();
  let refreshAfterCall=false;
  const boundary: AssistantExecutionBoundary = {
    signal, singleProviderAttempt: true,
    requestContext: {
      signal, settled: () => Boolean(saved || fatal || ordinary?.settled()),
      async prepare(messages) {
        if (!first) {
          router = await refresh();refreshAfterCall=false;
          if (routing && !await validateAssistantInferenceAdmission(site_id,routing)) fail('insufficient_credits');
        }
        first = false;
        stage?.('inference');
        if (input.vision && routing && ai_model) return privateVisualMessages(input.vision, routing, ai_model, messages);
      },
    },
    beforeModel: active, onModelMessage: async () => signal.throwIfAborted(), afterTurn: async () => signal.throwIfAborted(),
    async executeTool(call, execute) {
      await active();
      if (fatal || saved) return {success:false, executed:false, code:'TURN_SETTLED'};
      // Tools can arrive in a single provider batch. The next operation must
      // see newly available media and the staged-only writer immediately.
      if(refreshAfterCall){router=await refresh();refreshAfterCall=false;}
      if(ordinary && !ordinary.documentCall(call))return ordinary.dispatch(call,execute,router);
      const name = call.args?.action === 'call' ? call.args.name : undefined;
      const write = name === 'write_on_canvas';
      const audio = name === 'transcribe_canvas_video';
      stage?.(write ? 'write' : audio ? 'audio' : name ? 'read' : 'discovery');
      const result = await execute();
      refreshAfterCall=!!name;
      const code = result?.result?.error?.code ?? result?.error?.code ?? result?.code;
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
        }
      }
      return result;
    },
  };
  return withAssistantRouting(site_id, routing, async () => {
    const tool = {...router,execute:(args:unknown) => router.execute(args)};
    // Keep the executor's memoized invocation and synthetic rejection path.
    const tools=ordinary?.tools.map(t=>t.name!=='tools'?t:{...t,execute:(args:any)=>
      ordinary.documentTarget(args)?router.execute(args):t.execute(args)})??[tool];
    stage?.('inference');
    const run = () =>
      executeAssistantStep(input.messages, context.instance, {
        ...context.executionOptions, system_prompt: context.systemPrompt, custom_tools: tools,
        ownerConnectorContext: true, privateAssetsHydrated: true, use_sdk_tools: false,
        executionBoundary: boundary,
      });
    const result = await (ordinary ? run() : withCustomerOperation(`assistant-turn:${instance_id}:${operation}`, run, {durableBoundary:true})).catch(error => {
        if (isInsufficientCreditsError(error)) fail('insufficient_credits');
        if (fatal) throw fatal;
        if (error instanceof ScreenError) throw error;
        fail('unknown_outcome');
      });
    if (fatal) throw fatal;
    await active();
    if (saved) return {text:'',receipt:saved};
    if (ordinary?.settled())return {text:'',continuation:result.messages};
    if (!result.isDone || !result.text?.trim()) fail('unavailable');
    stage?.('verification');
    if(ordinary && !ordinary.privateDocument())return {text:result.text,continuation:result.messages};
    const receipt = await input.receipt();
    await active();
    if (staged && !receipt) {
      stage?.('write');
      fail('captions_not_saved');
    }
    return receipt ? {text:'',receipt} : {text:result.text.trim().slice(0,16000)};
  });
}
