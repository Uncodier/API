import { deflateSync, inflateSync } from 'node:zlib';
import { ArtifactStoreError, TRANSCRIPT_PREFIX } from '@/lib/harness/artifact-store';
import { SNAPSHOT_MAX_BYTES } from '@/lib/harness/engine-results';
import type { ArtifactStore, HarnessSession, Message } from '@/lib/harness/types';

export type Segment = NonNullable<HarnessSession['requirementMemory']>['segments'][number];
export type Storage = { artifacts: ArtifactStore; owner: string; run: { siteId: string; executionGeneration: number };
  redact: (text: string) => string };

// Incompressible input still fits the 1 MiB artifact limit after base64 encoding.
const PART_BYTES = 720_000;
const partKey = (start: number, end: number, index: number) =>
  `requirement-history:v1:${start}:${end}` + (index ? `:part:${index}` : '');

/** A segment is one logical history range, regardless of the storage chunks.
 * Verify every part before exposing any reference or advancing the checkpoint. */
export async function writeSegment(host: Storage, sessionId: string, start: number, rows: Message[], active: () => Promise<void>) {
  const raw = Buffer.from(JSON.stringify(rows));
  if (!host.artifacts.readTranscript || raw.length > SNAPSHOT_MAX_BYTES) return;
  const end = start + rows.length, ids: string[] = [];
  for (let offset = 0; offset < raw.length; offset += PART_BYTES) {
    await active();
    const text = TRANSCRIPT_PREFIX + deflateSync(raw.subarray(offset, offset + PART_BYTES)).toString('base64');
    const key = partKey(start, end, ids.length);
    const stored = await host.artifacts.put(sessionId, host.run.siteId, host.owner, key, text).catch(error => {
      if (error instanceof ArtifactStoreError && error.code === 'quota') return null;
      throw error;
    });
    if (!stored) return;
    if (await host.artifacts.readTranscript(sessionId, host.run.siteId, host.owner, key, stored.id) !== text) {
      throw new Error('Transcript archive not confirmed');
    }
    ids.push(stored.id);
  }
  return { start, end, id: ids[0], ...(ids.length > 1 && { more: ids.slice(1) }) };
}

export async function readSegment(host: Storage, sessionId: string, segment: Segment): Promise<Message[]> {
  const { start, end, id, more = [] } = segment;
  if (!host.artifacts.readTranscript || more.length >= Math.ceil(SNAPSHOT_MAX_BYTES / PART_BYTES)) {
    throw new Error('Invalid transcript manifest');
  }
  const parts: Buffer[] = [];
  for (const part of [id, ...more]) {
    const text = await host.artifacts.readTranscript(sessionId, host.run.siteId, host.owner, partKey(start, end, parts.length), part);
    parts.push(inflateSync(Buffer.from(text.slice(TRANSCRIPT_PREFIX.length), 'base64'), { maxOutputLength: PART_BYTES }));
  }
  // A multibyte character may straddle two physical parts.
  const rows = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (!Array.isArray(rows) || rows.length !== end - start) throw new Error('Invalid transcript segment');
  return rows;
}

/** Stop on malformed history. Normally leave recent turns intact, but a single
 * closed, oversized batch can itself exceed admission. Never archive a terminal
 * finish receipt needed by crash recovery. */
export function closedPrefix(rows: Message[]) {
  let end = 0, bytes = 2;
  const ids: string[] = [];
  const keep = Math.min(12, Math.max(1, Math.floor(rows.length / 4)));
  while (end < rows.length) {
    const row = rows[end];
    if (row.role === 'tool') break;
    const calls = row.toolCalls ?? [];
    const next = end + calls.length + 1;
    if (next > rows.length || rows[next]?.role === 'tool') break;
    const open = new Set(calls.map(c => c.id));
    if (open.size !== calls.length || (calls.length && row.role !== 'assistant')) break;
    for (let i = end + 1; i < next; i++) {
      const reply = rows[i];
      if (reply.role !== 'tool' || !reply.toolCallId || !open.delete(reply.toolCallId)) return { end, ids };
    }
    let batch = 0;
    for (let i = end; i < next; i++) batch += Buffer.byteLength(JSON.stringify(rows[i])) + 1;
    if (batch <= PART_BYTES && (next > rows.length - keep || bytes + batch > PART_BYTES)) break;
    if (next === rows.length && calls.some(call => call.name === 'finish_task')) break;
    bytes += batch;
    ids.push(...calls.map(c => c.id));
    end = next;
    if (bytes >= PART_BYTES) break;
  }
  return { end, ids };
}