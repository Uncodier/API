import type { AssistantExecutionBoundary } from '@/lib/services/robot-instance/assistant-execution-boundary';
import type { AssistantContext } from './types';

/** Deliberately no settlement classifier for writes. Only a single accepted,
 * native report, observed from model dispatch through the awaited end of turn,
 * is evidence for v2. Editable messages, effect gates and old executors cannot
 * create this in-process witness. Never serialize it into a plan or workflow. */
export function cancellationTrace() {
  let models = 0, messages = 0, calls = 0, ended = 0;
  let expected: string | undefined, accepted = false;
  const wrap = (base?: AssistantExecutionBoundary): AssistantExecutionBoundary => ({
    ...base,
    async beforeModel(input) { models++; await base?.beforeModel(input); },
    async onModelMessage(message) {
      messages++;
      const list = message?.tool_calls;
      expected = list?.length === 1 && list[0]?.type === 'function' ? list[0].id : undefined;
      await base?.onModelMessage(message);
    },
    async executeTool(call, execute) {
      calls++;
      const reply = await (base ? base.executeTool(call, execute) : execute());
      const routed = call.name === 'tools' && call.args?.action === 'call' && call.args.name === 'plan_result';
      const ack = routed && reply?.success === true && reply.name === 'plan_result' ? reply.result : !routed ? reply : null;
      accepted = Boolean(call.id && call.id === expected && (routed || call.name === 'plan_result') &&
        ack?.success === true && ack.accepted === true && ack.reported_status === 'cancelled');
      return reply;
    },
    async afterTurn(rows) { await base?.afterTurn(rows); ended++; },
  });
  return { wrap, verified: () => models === 1 && messages === 1 && calls === 1 && ended === 1 && accepted };
}

const live = new WeakMap<AssistantContext, ReturnType<typeof cancellationTrace>>();
export function attachCancellationTrace(context: AssistantContext) {
  const trace = cancellationTrace();
  live.set(context, trace);
  return trace;
}
export const readCancellationTrace = (context: AssistantContext) => live.get(context);