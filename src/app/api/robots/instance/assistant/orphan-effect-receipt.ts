import { createHash } from 'node:crypto';

export type OrphanEffect = 'record' | 'webSearch';

// Compare the native validated operation, not a title, model summary, or raw
// query. Canonical JSON ignores property ordering but preserves all values.
export function fingerprint(value: unknown) {
  const json = JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return createHash('sha256').update(json).digest('hex');
}

export function confirmedNative(name: OrphanEffect, reply: any) {
  return reply?.success === true && (name === 'record' ? typeof reply.data?.id === 'string' && !!reply.data.id :
    typeof reply.result === 'string' && reply.result.length > 0 && Array.isArray(reply.results));
}

export function observedEffect(message: any, name: OrphanEffect) {
  if (message?.role !== 'tool' || typeof message.tool_call_id !== 'string' ||
      ![name, 'tools'].includes(message.name) || typeof message.content !== 'string') return;
  try {
    const parsed = JSON.parse(message.content);
    if (parsed?.success !== true) return;
    const native = message.name === 'tools' ? parsed.name === name && parsed.result : parsed;
    if (!confirmedNative(name, native)) return;
    const { orphan_effect_receipt: receipt, ...result } = native;
    if (receipt?.tool === name && typeof receipt.operation === 'string' && receipt.outcome === fingerprint(result)) {
      return { operation: receipt.operation as string, outcome: receipt.outcome as string, result };
    }
  } catch { /* Prose, truncated results and malformed envelopes are not receipts. */ }
}
