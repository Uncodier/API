type AssistantRun = {
  runId: string;
  readonly status: Promise<string>;
  readonly returnValue: Promise<unknown>;
};

type StreamOptions = {
  signal?: AbortSignal;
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
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let delay: ReturnType<typeof setTimeout> | undefined;
      let wake: (() => void) | undefined;
      const finish = (close = true) => {
        if (closed) return;
        closed = true;
        clearTimeout(deadline);
        clearTimeout(delay);
        wake?.();
        options.signal?.removeEventListener('abort', onAbort);
        if (close) controller.close();
      };
      const event = (type: string, fields: Record<string, unknown>) => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({
          type, run_id: run.runId, instance_id: instanceId, ...fields,
        })}\n\n`));
      };
      const fail = (code: string, message: string, details: Record<string, unknown> = {}) => {
        event('error', { success: false, error: { code, message, ...details } });
        finish();
      };
      const onAbort = () => finish();
      stop = () => finish(false);
      if (options.signal?.aborted) { finish(); return; }
      options.signal?.addEventListener('abort', onAbort, { once: true });
      event('accepted', { user_log_id: userLogId, success: true });
      deadline = setTimeout(() => fail('ASSISTANT_RESPONSE_TIMEOUT',
        'The response connection timed out. The workflow may still be running; check this session before retrying.'), options.timeoutMs ?? 750_000);
      void (async () => {
        try {
          let lastHeartbeat = Date.now();
          while (!closed) {
            const status = await run.status;
            if (closed) return;
            if (status === 'failed' || status === 'cancelled') {
              fail(status === 'cancelled' ? 'ASSISTANT_WORKFLOW_CANCELLED' : 'ASSISTANT_WORKFLOW_FAILED',
                status === 'cancelled' ? 'Assistant execution was cancelled.' : 'Assistant execution failed. Check this session for details; its error log may be unavailable.');
              return;
            }
            if (status === 'completed') {
              const result = await run.returnValue;
              if (closed) return;
              if (result && typeof result === 'object' && (result as { success?: boolean }).success === false) {
                const executionStatus = (result as { execution_status?: string }).execution_status;
                const planNotices = {
                  PLAN_CONTINUATION_UNAVAILABLE: 'The requested plan is no longer available to continue. No replacement plan was started.',
                  PLAN_START_NOT_CONFIRMED: 'A start was requested, but this turn could not acquire the executor. No plan step was confirmed.',
                  PLAN_OWNERSHIP_UNAVAILABLE: 'This turn paused because the assistant could not verify who should execute the plan.',
                };
                const code = (result as { code?: unknown }).code;
                if (executionStatus === 'paused' && typeof code === 'string' && Object.hasOwn(planNotices, code)) {
                  event('paused', { execution_status: 'paused', user_log_id: userLogId, success: false,
                    error: { code, message: planNotices[code as keyof typeof planNotices] } });
                  finish();
                } else if (executionStatus === 'needs_input' || executionStatus === 'failed') {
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
                } else if ((result as { code?: string }).code === 'ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE') {
                  fail('ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE', 'The assistant paused because it could not verify access to all private sources. No tools were retried.');
                } else if ((result as { code?: string }).code === 'ASSISTANT_CHECKPOINT_REJECTED') {
                  fail('ASSISTANT_CHECKPOINT_REJECTED', 'The assistant paused because its latest result could not be saved safely. Check the last operation before retrying.');
                } else if (executionStatus === 'superseded') {
                  fail('ASSISTANT_WORKFLOW_SUPERSEDED', 'This execution no longer owns the turn. Check the current session status.');
                } else if ((result as { execution_status?: string }).execution_status === 'continuing') {
                  fail('ASSISTANT_WORKFLOW_CONTINUING', 'Assistant execution is continuing in the background. Check this session before sending again.');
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
          if (!closed) fail('ASSISTANT_STATUS_UNAVAILABLE',
            'Unable to confirm the assistant result. The workflow may still be running; check this session before retrying.');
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