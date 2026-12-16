import type { Log } from './instance-context-logs';

/** Only fixed labels and counts from the previous action's final tool receipt may
 * enter a reply when private history cannot be authorized. Never pass the row,
 * arguments, IDs, error strings or previous assistant prose to that inference. */
export type PreviousRecordFailure = {
  forAction: string;
  rejected: number;
  categoryOnlyOnBatch: boolean;
};

export function previousRecordFailure(logs: Log[], userId: string): PreviousRecordFailure | undefined {
  const actions = logs.filter(log => log.log_type === 'user_action' && log.trusted_user_action === true);
  const previous = actions.at(-2), current = actions.at(-1);
  if (!current || current.user_id !== userId || !previous || previous.user_id !== userId ||
      previous.details?.status !== 'completed') return;
  const snapshot = previous.details.assistant_recovery as { messages?: unknown; restrictedTurnEvidence?: unknown } | undefined;
  if (!Array.isArray(snapshot?.messages) || snapshot.restrictedTurnEvidence) return;
  const [request, receipt, answer] = snapshot.messages.slice(-3);
  if (answer?.role !== 'assistant' || answer.tool_calls?.length || receipt?.role !== 'tool' ||
      typeof receipt.tool_call_id !== 'string' || request?.role !== 'assistant' || request.tool_calls?.length !== 1) return;
  const call = request.tool_calls[0];
  if (call?.id !== receipt.tool_call_id || call.function?.name !== 'tools') return;
  try {
    const routed = JSON.parse(call.function.arguments);
    if (routed.action !== 'call' || routed.name !== 'record') return;
    const args = typeof routed.args === 'string' ? JSON.parse(routed.args) : routed.args;
    if (args?.action !== 'bulk_create' || !Array.isArray(args.items) || args.items.length < 1 || args.items.length > 25) return;
    const reply = JSON.parse(receipt.content), rows = reply.result?.results;
    if (reply.name !== 'record' || reply.success !== false || reply.result?.success !== false || !Array.isArray(rows) ||
        rows.length !== args.items.length || !rows.every((r, i) => r?.index === i && r.success === false &&
          r.error === 'Failed to create record: Record category not found or access denied')) return;
    return { forAction: current.id, rejected: rows.length, categoryOnlyOnBatch: typeof args.category_id === 'string' &&
      args.items.every((item: unknown) => !!item && typeof item === 'object' && !Object.hasOwn(item, 'category_id')) };
  } catch { return; } // Missing, partial or legacy receipt: no claim about the operation.
}