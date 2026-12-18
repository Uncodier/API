import { fingerprint, observedEffect } from './orphan-effect-receipt';

type Entry = { operation: string; result: { success: true; data: { id: string } }; reused?: boolean; group?: object };
type Action = 'create' | 'update';
const parse = (s: unknown) => { try { return typeof s === 'string' ? JSON.parse(s) : s; } catch { return undefined; } };
const nonRowWrites = new Set(['list', 'search', 'list_nodes', 'update_node']);
const sameId = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

/** Only inspect native Records protocol envelopes, never titles, model prose, or
 * object-shaped business data nested inside another tool's output. Old manual
 * and partial bulk replies can identify a row without identifying the effect. */
export function recordEffectHistory(messages: readonly any[]) {
  const entries: Entry[] = [], witnesses: string[] = [];
  const requests = new Map<string, { name: string; action?: string; recordId?: string; items?: any[]; intent: string }>();
  const describes = new Set<string>();
  const seenIds = new Set<string>();
  let ambiguous = false;
  for (const m of messages) {
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls)) for (const c of m.tool_calls) {
      const direct = c?.function?.name === 'record';
      if (!direct && c?.function?.name !== 'tools') continue;
      const args = parse(c.function.arguments);
      if (!direct && args?.action === 'describe' && args.name === 'record') { describes.add(c.id); continue; }
      if (!direct && !(c?.function?.name === 'tools' && args?.action === 'call' && args?.name === 'record')) continue;
      const intent = direct ? args : parse(args.args);
      if (typeof c.id !== 'string' || !c.id || seenIds.has(c.id)) ambiguous = true;
      seenIds.add(c.id);
      requests.set(c.id, { name:c.function.name, action:intent?.action, recordId:intent?.record_id, items:intent?.items,
        intent:fingerprint([intent]) });
    }
    if (m?.role !== 'tool') continue;
    const id = m.tool_call_id, request = requests.get(id), action = request?.action;
    if (!request && !['tools','record'].includes(m.name)) continue;
    const outer = parse(m.content);
    if (!request && describes.delete(id) && m.name === 'tools' && outer?.name === 'record' &&
        outer.success === true && outer.parameters && !Object.hasOwn(outer,'result')) continue;
    if (!request && m.name !== 'record' && !(m.name === 'tools' && outer?.name === 'record')) continue;
    requests.delete(id);
    // These actions don't mutate the parent Records row. A diagram write has
    // its own expected revision. Delete is only a proposal in this tool.
    const paired = request && request.name === m.name && (m.name === 'record' || outer?.name === 'record');
    if (request?.name === m.name && nonRowWrites.has(action ?? '')) continue;
    const native = m.name === 'record' ? outer : m.name === 'tools' && outer?.name === 'record' ? outer.result : undefined;
    if (request?.name === m.name && outer?.success === false && (outer.executed === false || native?.executed === false)) continue;
    // Retain ambiguous legacy evidence as well. Dropping it from the next
    // transcript would silently turn a blocked mutation into a fresh create.
    witnesses.push(fingerprint([id, m.name, request?.intent, m.content]));
    if (!paired) { ambiguous = true; continue; }
    const single = observedEffect(m, 'record');
    if (single && /^[a-f0-9]{64}$/.test(single.operation) &&
        (action === 'create' || (action === 'update' && sameId(single.result.data.id, request.recordId)))) {
      entries.push({...single, reused:native.orphan_effect_receipt.reused === true}); continue;
    }
    if ((action === 'bulk_create' || action === 'bulk_update') && outer?.success === true && native?.success === true &&
        Array.isArray(native.results) && native.results.length && native.results.length === request.items?.length &&
        native.results.every((r: any, i: number) => r?.index === i && typeof r.record_id === 'string' && r.record_id && r.success === true &&
          (action === 'bulk_create' || sameId(r.record_id, request.items?.[i]?.record_id)) &&
          r.orphan_effect_receipt?.tool === 'record' && typeof r.orphan_effect_receipt.operation === 'string' && /^[a-f0-9]{64}$/.test(r.orphan_effect_receipt.operation) &&
          r.orphan_effect_receipt.outcome === fingerprint({ success: true, data: { id: r.record_id } }))) {
      for (const r of native.results) entries.push({ operation: r.orphan_effect_receipt.operation, reused:r.orphan_effect_receipt.reused === true, result: { success:true, data:{id:r.record_id} } });
    } else ambiguous = true;
  }
  if ([...requests.values()].some(r => !nonRowWrites.has(r.action ?? ''))) ambiguous = true;
  return { entries, witnesses, ambiguous };
}

/** Updates describe transitions, not permanent idempotency keys. A prior A is
 * no longer the latest observed write to this row after B. Unrelated rows do
 * not invalidate its observation. Creates instead identify an existing insert. */
export function priorRecordEffect(history: ReturnType<typeof recordEffectHistory>, action: Action, operation: string,
  recordId?: string, group?: object) {
  if (history.ambiguous) throw new Error('Saved Records write lacks an exact receipt; reconcile before writing');
  if (action === 'update') {
    const latest = history.entries.findLast(e => !e.reused && sameId(e.result.data.id, recordId));
    return latest?.operation === operation ? latest.result : undefined;
  }
  // Identical items explicitly submitted together in a *new* bulk create
  // retain their multiplicity. Never conflate distinct confirmed insert IDs.
  const matches = history.entries.filter(e => e.operation === operation && (!group || e.group !== group));
  if (matches.length && (!matches.every(e => e.result.data.id === matches[0].result.data.id) ||
      (group && history.entries.some(e => e.group === group && e.operation === operation)))) {
    throw new Error('Multiple confirmed insert IDs; reconcile before writing');
  }
  return matches[0]?.result;
}