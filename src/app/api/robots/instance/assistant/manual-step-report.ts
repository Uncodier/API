import { normalizeToolOperationResult } from '@/lib/services/tool-operation-result';
import { checkpointHasUnknownToolEffect } from '@/lib/services/robot-instance/assistant-recovery-tool-effect';

function parse(value: any) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

// instance_history returns a page, not a success envelope. Match the native
// action (and log/offset for a read); never infer a read from an action name alone.
function historyPage(args: any, page: any): boolean {
  const request = args?.request ?? args;
  if (!request || page?.action !== request.action || typeof page?.has_more !== 'boolean') return false;
  if (request.action === 'list') return Array.isArray(page.logs) && (page.has_more
    ? typeof page.next_cursor?.id === 'string' && typeof page.next_cursor.created_at === 'string'
    : page.next_cursor === null);
  return request.action === 'read' && typeof request.log_id === 'string' && page.id === request.log_id &&
    page.offset === (request.offset ?? 0) && typeof page.content === 'string' && Number.isSafeInteger(page.total_chars) &&
    page.next_offset === (page.has_more ? page.offset + page.content.length : null);
}

function deniedBeforeEffect(value: any): boolean {
  return value?.executed === false || value?.error?.effectStarted === false;
}

// Only a *later* report can be a harmless duplicate. Require the exact host
// fence or executor skip, not just failure prose or an absent success receipt.
function skippedAfterReport(output: any): boolean {
  return output?.success === false && output.executed === false && output.accepted === undefined &&
    output.result === undefined && ((output.error?.code === 'STEP_RESULT_ALREADY_REPORTED' && output.error.effectStarted === false) ||
      (output.status === 'skipped' && output.error === 'single_turn_tool_limit'));
}

function settledOperation(routed: boolean, target: string, args: any, output: any, isError: boolean): boolean {
  if (routed) {
    if (typeof target !== 'string' || !target || (output?.name !== undefined && output.name !== target)) return false;
    // A router may itself reject before dispatch. That is evidence of no
    // effect, never a substitute for a missing native success receipt.
    if (output?.success === false && !Object.hasOwn(output, 'result')) return deniedBeforeEffect(output);
    if (output?.name !== target || output.result == null) return false;
  }
  const native = routed ? parse(output.result) : output;
  const outcome = normalizeToolOperationResult(native);
  if (outcome.outcome === 'failed') return deniedBeforeEffect(parse(outcome.payload));
  if (isError !== false || (routed && output.success !== true)) return false;
  if (target === 'instance_history' && outcome.outcome === 'unknown') return historyPage(args, native);
  if (target === 'record' && (args?.action === 'create' || args?.action === 'update')) {
    const id = native?.data?.id;
    return outcome.outcome === 'passed' && native.success === true && typeof id === 'string' && !!id &&
      (args.action === 'create' || id === args.record_id);
  }
  return outcome.outcome === 'passed';
}

/** Check evidence, not whether the task is worth retrying. Manual plans have a
 * broader tool catalog: don't replace the consumed checkpoint with a resumable
 * one if the transcript lost an operation or its acknowledgement. */
export function hasSettledReport(before: any[], result: any, report: { status: string; summary: string }, orphan = false): boolean {
  if (!Array.isArray(result.messages) || !Array.isArray(result.steps) || checkpointHasUnknownToolEffect(result.messages, orphan ? 'orphan' : undefined)) return false;
  const history = before.filter(m => m?.role !== 'system');
  const after = result.messages[0]?.role === 'system' ? result.messages.slice(1) : result.messages;
  if (!history.every((m,i) => JSON.stringify(m) === JSON.stringify(after[i]))) return false;
  const fresh = after.slice(history.length);
  const calls = fresh.flatMap((m: any) => m?.role === 'assistant' ? m.tool_calls ?? [] : []);
  const messages = fresh.filter((m: any) => m?.role === 'tool');
  const dispatched = result.steps.flatMap((s: any) => s?.toolCalls ?? []);
  const replies = result.steps.flatMap((s: any) => s?.toolResults ?? []);
  if (!calls.length || [messages, dispatched, replies].some(list => list.length !== calls.length)) return false;
  const used = new Set(history.flatMap(m => [m?.tool_call_id, ...(m?.tool_calls ?? []).map((c: any) => c.id)]));
  let matched = 0;
  for (const [i, call] of calls.entries()) {
    const id = call?.id, name = call?.function?.name;
    const message = messages[i], sent = dispatched[i], reply = replies[i];
    if (!id || used.has(id) || call.type !== 'function' || !name || message?.tool_call_id !== id || message.name !== name ||
        sent?.toolCallId !== id || sent.toolName !== name || reply?.toolCallId !== id || reply.toolName !== name) return false;
    used.add(id);
    const payload = reply.cleanedResult ?? reply.result;
    if (message.content !== (typeof payload === 'string' ? payload : JSON.stringify(payload))) return false;
    const args = parse(call.function.arguments);
    if (!args || JSON.stringify(sent.args) !== JSON.stringify(args)) return false;
    const routed = name === 'tools' && args?.action === 'call';
    const target = routed ? args.name : name;
    const intent = routed ? parse(args.args) : args;
    // Check the native receipt, not just the executor's projection for display.
    const output = parse(reply.result);
    if (matched) {
      // Nothing may be dispatched after an accepted result (including another report).
      if (reply.isError !== true || JSON.stringify(output) !== JSON.stringify(parse(payload)) || !skippedAfterReport(output)) return false;
      continue;
    }
    if (target === 'plan_result') {
      if (JSON.stringify(output) !== JSON.stringify(parse(payload))) return false;
      const ack = routed ? output?.result : output;
      if (reply.isError !== false ||
          (routed && (output?.success !== true || output.name !== 'plan_result')) ||
          intent?.status !== report.status || typeof intent.summary !== 'string' || intent.summary.trim() !== report.summary ||
          ack?.success !== true || ack.accepted !== true || ack.reported_status !== report.status) return false;
      matched++;
    } else if (!settledOperation(routed, target, intent, output, reply.isError)) return false;
  }
  return matched === 1;
}