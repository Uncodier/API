import { createHash } from 'node:crypto';

/** Snapshot before dispatch, not a reference to the executor's mutable message list.
 * System instructions, media hydration, usage and thought-only updates are not turns. */
export function capturePlanTurnCursor(messages: readonly any[]) {
  const hash = createHash('sha256');
  let count = 0;
  for (const m of messages) {
    if (m?.role !== 'assistant' && m?.role !== 'tool') continue;
    hash.update(JSON.stringify([m.role, m.content ?? '', m.tool_call_id ?? null,
      (m.tool_calls ?? []).map((c: any) => [c.id, c.function?.name, c.function?.arguments])]));
    count++;
  }
  return { count, digest:hash.digest('hex') };
}

/** One model-authored response, including its tool receipts when applicable.
 * Equal text in two separately appended turns is valid. A synthetic status string
 * in result.text, orphan receipt, or recycled transcript is not progress. */
export function hasFreshPlanTurn(cursor: ReturnType<typeof capturePlanTurnCursor>, after: unknown): boolean {
  if (!Array.isArray(after)) return false;
  const protocol = after.filter(m => m?.role === 'assistant' || m?.role === 'tool');
  if (protocol.length <= cursor.count) return false;
  if (capturePlanTurnCursor(protocol.slice(0,cursor.count)).digest !== cursor.digest) return false;
  const [m,...receipts] = protocol.slice(cursor.count);
  if (m.role !== 'assistant') return false;
  const calls = m.tool_calls ?? [];
  if (!Array.isArray(calls) || calls.length !== receipts.length) return false;
  if (!calls.length) return typeof m.content === 'string' ? !!m.content.trim() :
    Array.isArray(m.content) && m.content.some((part: any) => part?.type === 'text' && typeof part.text === 'string' && part.text.trim());
  const pending = new Map<string,string>();
  for (const c of calls) {
    if (typeof c?.id !== 'string' || !c.id || pending.has(c.id) || typeof c.function?.name !== 'string' || !c.function.name) return false;
    pending.set(c.id,c.function.name);
  }
  // A duplicate historical ID makes the new acknowledgement ambiguous, even
  // when the synthetic tail contains the same number of assistant/tool rows.
  if (protocol.slice(0,cursor.count).some(row => row.role === 'tool' ? pending.has(row.tool_call_id)
    : row.tool_calls?.some((c: any) => pending.has(c.id)))) return false;
  return receipts.every(r => r.role === 'tool' && typeof r.content === 'string' &&
    (!r.name || r.name === pending.get(r.tool_call_id)) && pending.delete(r.tool_call_id));
}