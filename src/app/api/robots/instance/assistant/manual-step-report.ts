/** Manual starts have a broader catalog than the scheduled Records host. Only
 * a positively witnessed report-only turn, not a caught exception, is retryable.
 * The executor may prepend its current system prompt or append final prose. */
export function manualReportOnly(step: any, before: any[], result: any, summary: string): boolean {
  const cp = step.result?.assistant_execution;
  if (cp) {
    if (step.status !== 'in_progress' || cp.state !== 'exhausted' || cp.version !== 1 ||
        cp.resultContractVersion !== 2 || !(cp.manualReportOnly === true || typeof cp.orphan_plan_claim_id === 'string') ||
        cp.awaitingInput || cp.manualResumeOnly || cp.inFlight || cp.billingUnconfirmed ||
        ['inFlightSince','lease_token','uncertainToolEffect'].some(key => Object.hasOwn(cp,key))) return false;
  } else if (step.status !== 'pending' || step.started_at != null || step.completed_at != null || step.actual_output != null ||
      step.result != null || step.error_message != null || (step.retry_count ?? 0) !== 0 || (step.artifacts != null &&
        (!Array.isArray(step.artifacts) || step.artifacts.length))) return false;
  if (!Array.isArray(result.messages) || !Array.isArray(result.steps)) return false;
  const history = before.filter(m => m?.role !== 'system');
  const after = result.messages[0]?.role === 'system' ? result.messages.slice(1) : result.messages;
  if (after.length < history.length || !history.every((m,i) => JSON.stringify(m) === JSON.stringify(after[i]))) return false;
  const [assistant, reply, ...tail] = after.slice(history.length);
  if (assistant?.role !== 'assistant' || assistant.tool_calls?.length !== 1 || reply?.role !== 'tool' || reply.name !== 'plan_result' ||
      tail.some((m: any) => m?.role !== 'assistant' || m.tool_calls?.length || m.function_call)) return false;
  const [call] = assistant.tool_calls;
  if (!call?.id || call.type !== 'function' || call.function?.name !== 'plan_result' || call.id !== reply.tool_call_id ||
      history.some(m => m?.tool_call_id === call.id || m?.tool_calls?.some((c: any) => c.id === call.id))) return false;
  const calls = result.steps.flatMap((s: any) => s?.toolCalls ?? []);
  const replies = result.steps.flatMap((s: any) => s?.toolResults ?? []);
  if (calls.length !== 1 || replies.length !== 1 || calls[0]?.toolName !== 'plan_result' || calls[0].toolCallId !== call.id ||
      replies[0]?.toolName !== 'plan_result' || replies[0].toolCallId !== call.id || replies[0].isError !== false) return false;
  const accepted = (r: any) => r?.success === true && r.accepted === true && r.status === 'failed';
  try {
    const args = JSON.parse(call.function.arguments);
    return args?.status === 'failed' && typeof args.summary === 'string' && args.summary.trim() === summary &&
      accepted(JSON.parse(reply.content)) && accepted(replies[0].result);
  } catch { return false; }
}
