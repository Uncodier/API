export { searchKey } from '@/lib/services/robot-instance/paid-search';
import type { HarnessSession, ToolCall, ToolResult } from '@/lib/harness/types';

/** Describe next-action evidence, never decide completion or count successful turns as failures. */
export function activityGuidance(session: HarnessSession, generation: number) {
  const failure = session.protocolFailure;
  if (failure?.generation === generation) {
    return 'No delivery was accepted. Take the next authorized action or call finish_task alone with outcome and summary only. Do not narrate progress in place of an action.';
  }
  const latest = session.messages.findLast(row => row.role === 'assistant');
  const calls = latest?.toolCalls;
  if (!calls?.length) return '';
  if (calls.every(call => ['read_session_history', 'requirement_progress', 'finish_task'].includes(call.name))) {
    return 'No further status acknowledgement or archive scan is required. A cursor or report alone is not progress. Identify a concrete remaining gap, use current evidence, change approach or deliver with limitations. For Records use verify_record_updates rather than recounting receipts.';
  }
  if (calls.every(call => call.name === 'verify_record_updates')) {
    return 'Use only confirmed counts and address actual discrepancies. Failed or incomplete reads do not prove coverage. Do not recount receipts or treat a row count as proof of quality.';
  }
  return '';
}

export function activityKind(calls: ToolCall[]) {
  const kinds = new Set(calls.map(call => {
    switch (call.name) {
      case 'webSearch': return 'research';
      case 'read_session_history': return 'history';
      case 'verify_record_updates': return 'verification';
      case 'requirement_progress': return 'progress';
      case 'finish_task': return 'delivery_request';
      default: return 'other';
    }
  }));
  return kinds.size > 1 ? 'mixed' : [...kinds][0] ?? 'prose';
}

/** Failed protocol operations only. A valid tool turn, even a read, never
 * consumes this retry policy. Absolute receipt positions survive compaction. */
export function recordProtocolResult(session: HarnessSession, generation: number, issue?: string) {
  if (!issue) { delete session.protocolFailure; return; }
  const before = session.protocolFailure;
  const attempts = before?.generation === generation && before.issue === issue ? before.attempts + 1 : 1;
  session.protocolFailure = { generation, issue, attempts };
}

export function rememberSearch(session: HarnessSession, generation: number, key: string, receiptIndex: number,
  result: ToolResult) {
  if (!result.ok || !result.output || typeof result.output !== 'object' || !('success' in result.output) ||
      result.output.success !== true) return;
  const previous = session.searchReceipts?.generation === generation ? session.searchReceipts.entries : [];
  session.searchReceipts = { generation, entries: [...previous, { key, receiptIndex }].slice(-256) };
}
