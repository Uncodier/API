import { interruptedPauseMessage, isInterruptedPauseReason } from './interrupted-pause-policy';
import { readResponseActionStatus, type ResponseActor } from './response-action-status';
import type { finishCanvasAsk } from './finish-canvas-ask';

function pauseNotice(result: { code?: unknown; reason?: unknown }) {
  switch (result.code) {
    case 'ASSISTANT_INTERRUPTED_PAUSED':
      return { code: result.code, message: interruptedPauseMessage(isInterruptedPauseReason(result.reason) ? result.reason : 'execution_interrupted'),
        ...(isInterruptedPauseReason(result.reason) && { reason: result.reason }) };
    case 'ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE':
      return { code: result.code, message: interruptedPauseMessage('context_unavailable') };
    case 'ASSISTANT_CHECKPOINT_REJECTED':
      return { code: result.code, message: 'This turn paused because the assistant could not safely save its latest result.' };
    case 'ASSISTANT_EVIDENCE_DELIVERED':
      return { code: result.code, message: 'The assistant reported the available results. Completion of the interrupted operation is unconfirmed.' };
    case 'PLAN_CONTINUATION_UNAVAILABLE':
      return { code: result.code, message: 'The previous plan is no longer available to continue. No replacement plan was started.' };
    case 'PLAN_START_NOT_CONFIRMED':
      return { code: result.code, message: 'A start was requested, but this turn could not acquire the executor. No plan step was confirmed.' };
    case 'PLAN_CONTEXT_OVERFLOW':
      return { code: result.code, message: 'The required step instructions and tools exceed this model’s input budget. No model request or tool action ran for this turn. Earlier progress is preserved.' };
    case 'PLAN_RECONCILIATION_REQUIRED':
      return { code: result.code, message: 'This turn stopped because a plan operation could not be confirmed. Verify the current plan state before resuming; the operation was not repeated.' };
    case 'PLAN_OWNERSHIP_UNAVAILABLE':
      return { code: result.code, message: 'This turn paused because the assistant could not verify who should execute the plan.' };
    default:
      return { code: 'ASSISTANT_WORKFLOW_PAUSED', message: 'This turn paused before the request was complete.' };
  }
}

type AssistantRun = {
  runId: string;
  readonly status: Promise<string>;
  readonly returnValue: Promise<unknown>;
};

type StreamOptions = {
  actor?: ResponseActor;
  signal?: AbortSignal;
  fulfillCanvas?: (signal: AbortSignal) => ReturnType<typeof finishCanvasAsk>;
  pollMs?: number;
  timeoutMs?: number;
};

/** The workflow persists output in logs, not getWritable(). An empty default
 * stream is not an acknowledgement, completion, or error channel. Poll status
 * only while connected; read returnValue only once the run is terminal. */
export function assistantResponseStream(
  run: AssistantRun,
  instanceId: string,
  userLogId: string,
  options: StreamOptions = {},
): Response {
  const encoder = new TextEncoder();
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let reconcilingFailure = false;
      const observation = new AbortController();
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let delay: ReturnType<typeof setTimeout> | undefined;
      let wake: (() => void) | undefined;
      const finish = (close = true) => {
        if (closed) return;
        closed = true;
        observation.abort();
        clearTimeout(deadline);
        clearTimeout(delay);
        wake?.();
        options.signal?.removeEventListener('abort', onAbort);
        if (close) controller.close();
      };
      const event = (type: string, fields: Record<string, unknown>) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({
          type, run_id: run.runId, instance_id: instanceId, user_log_id: userLogId, ...fields,
        })}\n\n`));
      };
      const fail = (code: string, message: string, details: Record<string, unknown> = {}) => {
        event('error', { success: false, error: { code, message, ...details } });
        finish();
      };
      const unconfirmed = () => {
        event('unconfirmed', { execution_status: 'unconfirmed', success: false, error: {
          code: 'ASSISTANT_STATUS_UNAVAILABLE', message: 'The status of this turn could not be confirmed. Check the original conversation for updates.',
        } });
        finish();
      };
      const onAbort = () => finish();
      stop = () => finish(false);
      if (options.signal?.aborted) { finish(); return; }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      event('accepted', { success: true });
      deadline = setTimeout(() => reconcilingFailure ? unconfirmed() : fail('ASSISTANT_RESPONSE_TIMEOUT',
        'The response connection timed out. Check this conversation for updates.'), options.timeoutMs ?? 750_000);
      void (async () => {
        try {
          let lastHeartbeat = Date.now();
          while (!closed) {
            const status = await run.status;
            if (closed) return;
            if (status === 'failed') {
              // Preserve the SDK failure for operators. It is not a checkpoint, and
              // reading the failed returnValue would only rethrow the workflow error.
              reconcilingFailure = true;
              console.warn('[Assistant SSE] Observed failed workflow run', { runId: run.runId, userLogId });
              const action = await readResponseActionStatus(options.actor, instanceId, userLogId, observation.signal);
              if (closed) return;
              if (action.status === 'paused') {
                const code = action.reason === 'checkpoint_rejected' ? 'ASSISTANT_CHECKPOINT_REJECTED'
                  : action.reason ? 'ASSISTANT_INTERRUPTED_PAUSED' : 'ASSISTANT_WORKFLOW_PAUSED';
                event('paused', { execution_status: 'paused', success: false, error: pauseNotice({ code, reason: action.reason }) });
                finish();
              } else if (action.status === 'completed') {
                // Only the conversation checkpoint is known; no task output or plan result is available here.
                event('completed', { success: true, data: { instance_id: instanceId, user_log_id: userLogId, execution_status: 'conversation_completed' } });
                finish();
              } else unconfirmed();
              return;
            }
            if (status === 'cancelled') {
              fail('ASSISTANT_WORKFLOW_CANCELLED', 'Assistant execution was cancelled.');
              return;
            }
            if (status === 'completed') {
              const result = await run.returnValue;
              if (closed) return;
              const outcome = result && typeof result === 'object' ? result as {
                execution_status?: string; success?: boolean; code?: unknown; reason?: unknown;
              } : undefined;
              const executionStatus = outcome?.execution_status;
              if (executionStatus === 'canvas_requested') {
                const locator = result as {instance_id?:unknown;user_log_id?:unknown};
                if (!options.fulfillCanvas || locator.instance_id !== instanceId || locator.user_log_id !== userLogId) { unconfirmed(); return; }
                const heartbeat=setInterval(()=>{if(!closed)controller.enqueue(encoder.encode(': keep-alive\n\n'));},15000);
                try {
                  const delivery=await options.fulfillCanvas(observation.signal);
                  if (delivery.canvas_outcome==='completed') {
                    event('completed',{success:true,data:{instance_id:instanceId,user_log_id:userLogId,execution_status:'conversation_completed',...delivery}});
                  } else {
                    event(delivery.canvas_outcome==='paused'?'paused':'error',{success:false,execution_status:delivery.canvas_outcome,...delivery});
                  }
                  finish();
                } finally {clearInterval(heartbeat);}
                return;
              }
              // A completed workflow run is not necessarily completed work. Keep
              // v1's non-success envelope for older consumers; newer ones observe
              // the semantic event directly. Never forward a partial/private result.
              if (outcome && (executionStatus === 'continuing' || (executionStatus === 'paused' && outcome.code !== 'INSUFFICIENT_CREDITS'))) {
                const notice = executionStatus === 'continuing'
                  ? { code: 'ASSISTANT_WORKFLOW_CONTINUING', message: 'The assistant is continuing in the background.' }
                  : pauseNotice(outcome);
                event(executionStatus, { execution_status: executionStatus, success: false, error: notice });
                finish();
              } else if (executionStatus === 'unconfirmed') {
                unconfirmed();
              } else if (outcome?.success === false || (executionStatus === 'paused' && outcome?.code === 'INSUFFICIENT_CREDITS')) {
                if (executionStatus === 'cancelled' || executionStatus === 'needs_input' || executionStatus === 'failed' || executionStatus === 'progress_report') {
                  // The conversation was delivered even though the logical work
                  // is not successful. Preserve its actual question/conclusion;
                  // the nested execution status must not become a generic error.
                  event('completed', { success: true, data: result });
                  finish();
                } else if ((result as { code?: string }).code === 'INSUFFICIENT_CREDITS') {
                  const creditResult = result as { message?: unknown; next_credit_reset_at?: unknown };
                  fail('INSUFFICIENT_CREDITS', typeof creditResult.message === 'string' ? creditResult.message
                    : 'Tus créditos se han agotado para continuar este ciclo.', {
                    next_credit_reset_at: typeof creditResult.next_credit_reset_at === 'string' ? creditResult.next_credit_reset_at : null,
                  });
                } else if (executionStatus === 'superseded') {
                  fail('ASSISTANT_WORKFLOW_SUPERSEDED', 'This execution no longer owns the turn. Check the current session status.');
                } else {
                  fail('ASSISTANT_WORKFLOW_INCOMPLETE', 'Assistant execution did not finish. Check the current session status.');
                }
              } else {
                event('completed', { success: true, data: result });
                finish();
              }
              return;
            }
            if (Date.now() - lastHeartbeat >= 15_000) {
              controller.enqueue(encoder.encode(': keep-alive\n\n'));
              lastHeartbeat = Date.now();
            }
            await new Promise<void>(resolve => {
              wake = resolve;
              delay = setTimeout(resolve, options.pollMs ?? 1500);
            });
          }
        } catch {
          // Never expose provider payloads, prompts, stacks or credentials.
          if (!closed) unconfirmed();
        }
      })();
    },
    cancel() { stop(); },
  });
  return new Response(body, { headers: {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Workflow-Run-Id': run.runId,
    'X-Assistant-Stream-Version': '1',
  } });
}