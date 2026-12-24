import { z } from 'zod';
import { operationFingerprint, redactData } from '@/lib/harness/security';
import { sameJson } from '@/lib/harness/store';
import type { HarnessSession, ToolCall, ToolResult } from '@/lib/harness/types';
import { readSegment, type Storage } from './requirement-archive';

const fields = z.string().max(100).regex(/^(title|summary|description|category_id|status|relations|data(?:\.[^\s.]+)?)$/);
const query = z.object({ category_id: z.string().uuid(), protected_fields: z.array(fields).max(16).default([]),
  offset: z.number().int().min(0).safe().default(0) }).strict();

export const verifyRecordUpdates = {
  name: 'verify_record_updates',
  description: 'Check session Record update receipts by ID against one entire category. Before updating, record.list the full category (limit 100) to capture a baseline. After writes, call once instead of counting history. Compares a fresh read with that baseline for protected_fields (e.g. title, data.Features). Reports session-wide updates outside this set separately. Not proof of quality. Page only unresolved differences.',
  parameters: { type: 'object', additionalProperties: false, required: ['category_id'], properties: {
    category_id: { type: 'string', format: 'uuid' }, protected_fields: { type: 'array', maxItems: 16, items: { type: 'string' } },
    offset: { type: 'integer', minimum: 0 },
  } },
};

type Row = Record<string, unknown> & { id: string; updated_at: string };
type Event = { id: string; state: 'confirmed' | 'failed' | 'unknown' | 'not_executed'; index: number; generation: number | null;
  changes: Record<string, unknown> };
const uuid = z.string().uuid();
function parse(text: string) {
  try { return JSON.parse(text); } catch { return null; }
}

function inventory(data: any, siteId: string, categoryId: string) {
  if (data?.offset !== 0 || !Array.isArray(data.records) || data.records.length !== data.total || data.total > 100) return;
  const rows = new Map<string, Row>();
  for (const row of data.records) {
    if (!uuid.safeParse(row?.id).success || rows.has(row.id) || row.site_id !== siteId || row.category_id !== categoryId ||
        typeof row.updated_at !== 'string' || !Number.isFinite(Date.parse(row.updated_at))) return;
    rows.set(row.id, row);
  }
  return rows;
}

function recordArgs(call: ToolCall) {
  const outer = parse(call.arguments);
  if (call.name === 'record') return outer;
  if (call.name !== 'tools' || outer?.name !== 'record' || outer.action !== 'call') return;
  return typeof outer.args === 'string' ? parse(outer.args) : outer.args;
}

function fieldValue(row: Row, field: string) {
  let value: unknown = row;
  for (const key of field.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return JSON.stringify(value)?.includes('[REDACTED') ? undefined : value;
}

async function* batches(session: HarnessSession, host: Storage, active: () => Promise<void>) {
  let start = 0;
  for (const segment of session.requirementMemory?.segments ?? []) {
    await active();
    if (segment.start !== start) throw new Error('Missing transcript segment');
    yield { rows: await readSegment(host, session.id, segment), start };
    start = segment.end;
  }
  if (start !== (session.requirementMemory?.through ?? 0)) throw new Error('Incomplete transcript');
  yield { rows: session.messages, start };
}

/** Read-only projection. Never trust a model's list of successes, summary, or
 * nested history page. No raw record fields or tool arguments are returned. */
export async function recordEvidence(session: HarnessSession, host: Storage, input: unknown,
  active: () => Promise<void>, read: (categoryId: string) => Promise<unknown>): Promise<ToolResult> {
  const { category_id, protected_fields, offset } = query.parse(input);
  let baseline: Map<string, Row> | undefined;
  let baselineIndex: number | null = null;
  const events: Event[] = [];
  let incomplete = false;
  for await (const { rows, start } of batches(session, host, active)) {
    const calls = new Map<string, ToolCall>();
    for (const [i, message] of rows.entries()) {
      if (message.role === 'assistant') for (const call of message.toolCalls ?? []) calls.set(call.id, call);
      if (message.role !== 'tool' || !message.toolCallId) continue;
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      const args = recordArgs(call);
      if (!args || !['list', 'update', 'bulk_update'].includes(args.action)) continue;
      if (args.action === 'list' && (baseline || events.length || args.query || args.title || args.record_id || args.status || args.data_filter)) continue;
      let receipt = parse(message.content);
      if (receipt?.truncated && typeof receipt.artifact?.id === 'string') {
        await active();
        const text = await host.artifacts.readResult?.(session.id, host.run.siteId, host.owner, call.id, receipt.artifact.id);
        receipt = text ? parse(text) : undefined;
      }
      const outer = receipt?.output;
      const result = call.name === 'tools' ? outer?.name === 'record' ? outer.result : undefined : outer;
      if (args.action === 'list') {
        if (receipt?.ok && result?.success === true && (args.category_id === category_id || args.category_name)) {
          baseline = inventory(result.data, host.run.siteId, category_id);
          if (baseline?.size === 0 && args.category_id !== category_id) baseline = undefined;
          if (baseline) baselineIndex = start + i;
        }
        continue;
      }
      const bulk = args.action === 'bulk_update';
      const items = bulk ? args.items : [args];
      if (!Array.isArray(items) || !items.length) { incomplete = true; continue; }
      const replies = bulk ? result?.results : [{ index: 0, record_id: result?.data?.id, success: result?.success }];
      for (const [index, item] of items.entries()) {
        if (!uuid.safeParse(item?.record_id).success) { incomplete = true; continue; }
        const id = item.record_id.toLowerCase();
        const matches = Array.isArray(replies) ? replies.filter(r => r?.index === index) : [];
        const match = matches.length === 1 && matches[0].record_id?.toLowerCase?.() === id ? matches[0] : undefined;
        const failedBeforeDispatch = receipt?.error?.effectStarted === false;
        const confirmed = match?.success === true && (receipt?.ok === true && result?.success === true ||
          bulk && result?.success === false && result.results.some((r: any) => r?.success === false));
        const state = failedBeforeDispatch ? 'not_executed' : confirmed ? 'confirmed' : match?.success === false ? 'failed' : 'unknown';
        const changes = Object.fromEntries(Object.entries(item).filter(([key]) =>
          ['title', 'description', 'summary', 'data', 'status', 'relations', 'category_id'].includes(key)));
        if (item.content !== undefined || item.text !== undefined) changes.description = item.content ?? item.text;
        events.push({ id, state, index: start + i, generation: message.requirementGeneration ?? null, changes });
      }
    }
  }
  await active();
  const fresh = await read(category_id);
  await active();
  const current = inventory(redactData(fresh, host.redact), host.run.siteId, category_id);
  return compareInventory({ baseline, current, events, incomplete, baselineIndex, protected_fields, offset });
}

function compareInventory({ baseline, current, events, incomplete, baselineIndex, protected_fields, offset }: {
  baseline?: Map<string, Row>; current?: Map<string, Row>; events: Event[]; incomplete: boolean;
  baselineIndex: number | null; protected_fields: string[]; offset: number;
}): ToolResult {
  const confirmed = new Map<string, Event>();
  const duplicates = new Set<string>();
  const exceptions: { id: string; reason: string; index?: number; field?: string }[] = [];
  const counts = { failed: 0, unknown: 0, not_executed: 0 };
  for (const event of events) {
    const { id, state, index } = event;
    if (state !== 'confirmed') {
      counts[state]++;
      exceptions.push({ id, index, reason: state });
      continue;
    }
    const previous = confirmed.get(id);
    if (previous) { duplicates.add(id); exceptions.push({ id, index, reason: 'repeated_update' }); }
    confirmed.set(id, { ...event, changes: { ...previous?.changes, ...event.changes } });
  }
  let missing = 0, extra = 0, membershipChanges = 0, matched = 0, changed = 0, unknownFields = 0;
  if (baseline) {
    for (const [id, before] of baseline) {
      const receipt = confirmed.get(id);
      if (!receipt) { missing++; exceptions.push({ id, reason: 'missing_receipt' }); }
      if (!current) continue;
      const after = current.get(id);
      if (!after) { membershipChanges++; exceptions.push({ id, reason: 'removed' }); continue; }
      if (receipt) {
        const entries = Object.entries(receipt.changes);
        if (entries.length && entries.every(([key, value]) => value !== undefined && sameJson(value, fieldValue(after, key)))) matched++;
        else exceptions.push({ id, index: receipt.index, reason: 'write_not_verified' });
      }
      for (const field of new Set(protected_fields)) {
        const original = fieldValue(before, field), actual = fieldValue(after, field);
        if (original === undefined || actual === undefined) {
          unknownFields++; exceptions.push({ id, field, reason: 'field_unverified' });
        } else if (!sameJson(original, actual)) {
          changed++; exceptions.push({ id, field, reason: 'field_changed' });
        }
      }
    }
    for (const [id, event] of confirmed) if (!baseline.has(id)) {
      extra++; exceptions.push({ id, reason: 'outside_inventory', index: event.index });
    }
    if (current) for (const id of current.keys()) if (!baseline.has(id)) {
      membershipChanges++; exceptions.push({ id, reason: 'added' });
    }
  }
  const revision = (rows?: Map<string, Row>) => rows && operationFingerprint('inventory',
    [...rows].map(([id, row]) => [id, row.updated_at]).sort()) || null;
  return { ok: true, output: {
    scope: 'Session update receipts across generations, not permission, quality or proof of completion.',
    baselineIndex, baselineRevision: revision(baseline), currentRevision: revision(current),
    expected: baseline?.size ?? null, current: current?.size ?? null, incomplete,
    confirmedUnique: confirmed.size, repeatedIds: duplicates.size, ...counts,
    receiptGenerations: [...new Set(events.map(event => event.generation))].slice(0, 20),
    confirmedInInventory: baseline ? baseline.size - missing : null,
    missing: baseline ? missing : null, outside: baseline ? extra : null,
    membershipChanges: baseline && current ? membershipChanges : null,
    persistedMatches: baseline && current ? matched : null,
    protectedFieldsChecked: protected_fields,
    changed: baseline && current && protected_fields.length ? changed : null,
    unknownFields: baseline && current && protected_fields.length ? unknownFields : null,
    exceptions: exceptions.slice(offset, offset + 20), nextOffset: offset + 20 < exceptions.length ? offset + 20 : null,
    note: 'Null means unverified (requires complete single-page reads of up to 100 rows). A failed write may have effects. Do not replay it or assume a changed field was regenerated.',
  } };
}
