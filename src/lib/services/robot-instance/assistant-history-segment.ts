import { createHash } from 'node:crypto';
import { checkpointHasUnknownToolEffect } from './assistant-recovery-tool-effect';
import {
  canonicalRecoveryJson, cloneRecoveryJson, isRecord, MAX_RECOVERY_MESSAGES_BYTES,
  parseRecoveryCheckpoint, RecoveryError, type AssistantRecoveryScope, type AssistantRecoverySnapshot,
} from './assistant-recovery-schema';

type Head = NonNullable<AssistantRecoverySnapshot['history']>;
export type HistorySegment = { head: Head; previous: Head | null; rows: unknown[] };

function digest(scope: AssistantRecoveryScope, previous: Head | null, rows: unknown[]) {
  return createHash('sha256').update(canonicalRecoveryJson([scope.siteId, scope.instanceId,
    scope.userId, scope.userMessageLogId, previous, rows])).digest('hex');
}

export function verifyHistorySegment(scope: AssistantRecoveryScope, segment: HistorySegment) {
  const { previous, rows, head } = segment;
  if (!Array.isArray(rows) || !rows.length || (previous?.through ?? 0) + rows.length !== head.through ||
      digest(scope, previous, rows) !== head.digest) throw new RecoveryError('invalid_state');
}

/** Only after the normal privacy projection. Never archive part of a batch,
 * an unpaired reply, a user instruction or the latest batch. The SQL writer
 * stores the exact removed rows and advances the head in the same CAS. */
export function segmentHistory(scope: AssistantRecoveryScope, messages: unknown[], previous: Head | undefined) {
  if (Buffer.byteLength(JSON.stringify(messages)) <= MAX_RECOVERY_MESSAGES_BYTES) return;
  const fail = (): never => { throw new RecoveryError('invalid_state'); };
  const groups: { start: number; end: number; bytes: number }[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < messages.length;) {
    const start = i;
    const row = messages[i++];
    if (!isRecord(row)) return fail();
    if (row.role === 'system' || row.role === 'user') continue;
    const calls = row.tool_calls ?? [];
    if (row.role !== 'assistant' || !Array.isArray(calls)) return fail();
    const pending = new Map<string, string>();
    for (const call of calls) {
      if (typeof call?.id !== 'string' || !call.id || seen.has(call.id) ||
          typeof call.function?.name !== 'string' || !call.function.name) return fail();
      seen.add(call.id);
      pending.set(call.id, call.function.name);
    }
    while (pending.size) {
      const reply = messages[i++];
      if (!isRecord(reply) || reply.role !== 'tool' || typeof reply.tool_call_id !== 'string' ||
          typeof reply.content !== 'string' || (reply.name && reply.name !== pending.get(reply.tool_call_id)) ||
          !pending.delete(reply.tool_call_id)) return fail();
    }
    const bytes = Buffer.byteLength(JSON.stringify(messages.slice(start, i)));
    if (bytes > MAX_RECOVERY_MESSAGES_BYTES) return fail();
    groups.push({ start, end: i, bytes });
  }
  const latest = groups.pop();
  if (!latest || !groups.length) return fail();
  let bytes = latest.bytes;
  // Keep a useful contiguous tail. Always leave at least one group to offload.
  while (groups.length > 1 && bytes + groups.at(-1)!.bytes <= MAX_RECOVERY_MESSAGES_BYTES / 4) {
    bytes += groups.pop()!.bytes;
  }
  const rows: unknown[] = [], kept: unknown[] = [];
  let cursor = 0;
  for (const group of groups) {
    kept.push(...messages.slice(cursor, group.start));
    rows.push(...messages.slice(group.start, group.end));
    cursor = group.end;
  }
  kept.push(...messages.slice(cursor));
  // Hostile media and invalid content must not disappear into storage just
  // because the active window happens to be valid.
  cloneRecoveryJson(rows, MAX_RECOVERY_MESSAGES_BYTES * 2);
  parseRecoveryCheckpoint({ messages: kept });
  const head = { digest: digest(scope, previous ?? null, rows), through: (previous?.through ?? 0) + rows.length };
  const segment: HistorySegment = { head, previous: previous ?? null, rows };
  return { segment, messages: kept, uncertain: checkpointHasUnknownToolEffect(rows) };
}