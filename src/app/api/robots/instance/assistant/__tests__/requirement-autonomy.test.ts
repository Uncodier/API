import { randomUUID } from 'node:crypto';
import { createSession } from '@/lib/harness/session';
import type { Message } from '@/lib/harness/types';
import { createRedactor } from '@/lib/harness/security';
import { providerMessages } from '../requirement-memory';
import { createMemoryArtifactStore } from '@/lib/harness/artifact-store';
import { createMemorySessionStore } from '@/lib/harness/memory-store';
import { persistResult } from '@/lib/harness/engine-results';
import { writeSegment } from '../requirement-archive';
import { recordEvidence } from '../requirement-record-evidence';
import { assessBenchmark, benchmark, referenceSpend, reconcileBenchmark, type BenchmarkRun } from './helpers/requirement-benchmark';
import { canUseToolScreen } from '@/app/api/agents/tools/router/screen-access';

test('R6: archived ranges are optional; a long transcript is not the default provider request', () => {
  const session = createSession({ executionEnvironment: 'cloud', objective: 'Compare equivalent plans only' });
  session.requirementMemory = { through: 580, generation: 7, segments: [], callIds: [], observations: [],
    lastInstruction: 'Do not publish', instructionIndex: 12 };
  session.messages = Array.from({ length: 99 }, (_, i): Message[] => [
    { role: 'assistant', content: '', toolCalls: [{ id: `page_${i}`, name: 'read_session_history', arguments: JSON.stringify({ offset: i }) }] },
    { role: 'tool', toolCallId: `page_${i}`, content: JSON.stringify({ ok: true, output: { messages: ['x'.repeat(6000)] } }) },
  ]).flat();
  const before = structuredClone(session);
  const rows = providerMessages(session, createRedactor(), 7);
  const bytes = Buffer.byteLength(JSON.stringify(rows));
  console.info('RA-08 synthetic history projection, bytes (not provider tokens):', bytes);
  expect(bytes).toBeLessThan(48000);
  expect(rows[0].content).not.toMatch(/verify offsets/i);
  expect(rows[0].content).toContain('Do not publish');
  expect(rows.at(-1)?.tool_call_id).toBe('page_98');
  expect(rows.filter(r => r.tool_calls).flatMap(r => r.tool_calls!.map(c => c.id)))
    .toEqual(rows.filter(r => r.role === 'tool').map(r => r.tool_call_id));
  expect(session).toEqual(before);
});

test('R6: compacting even one segment does not assign an exhaustive review', () => {
  const session = createSession({ executionEnvironment: 'cloud', objective: 'Research' }, randomUUID());
  session.requirementMemory = { through: 580, generation: 7, segments: [], callIds: [], observations: [] };
  expect(providerMessages(session, createRedactor(), 7)[0].content).not.toMatch(/verify offsets/i);
});

test('R5 oracle rejects blanket disclaimers, unsupported links, duplicate IDs and wrong arithmetic even with 99 writes', () => {
  const manifest = benchmark();
  const answers = manifest.inventory.map(({ baseline, sources, expected }) => ({ id: baseline.id,
    conclusion: structuredClone(expected), urls: sources.map(s => s.url), explanation: `Classification: ${expected.kind}` }));
  expect(assessBenchmark(manifest, answers)).toBe(true);
  expect(assessBenchmark(manifest, answers.map(a => ({ ...a, conclusion: { kind: 'no_evidence', mean: null, n: 0 } })))).toBe(false);
  expect(assessBenchmark(manifest, [...answers.slice(1), answers[1]])).toBe(false);
  const wrongSource = structuredClone(answers); wrongSource[0].urls[0] = 'https://unverified.example.test';
  expect(assessBenchmark(manifest, wrongSource)).toBe(false);
  answers[0].conclusion.mean = 99;
  expect(assessBenchmark(manifest, answers)).toBe(false);
  expect(referenceSpend(manifest, { input: 1_000_000, output: 100_000, searches: 5 })).toBe(4.875);
  expect(() => referenceSpend(manifest, { input: NaN, output: 0, searches: 0 })).toThrow('Missing usage');
});

test('RA-18 accounting rehearsal includes auxiliary calls; synthetic exports are not real-model passes',()=>{
  const manifest=benchmark();
  const runs:BenchmarkRun[]=[11,12,13].map(sequence=>{
    const operations:BenchmarkRun['operations']=[
      {id:randomUUID(),kind:'model',input:5000,output:200,netMicros:29_800_000},
      {id:randomUUID(),kind:'search',input:0,output:0,netMicros:100_000},
      {id:randomUUID(),kind:'auxiliary',input:500,output:20,netMicros:100_000},
    ];
    return {id:randomUUID(),sequence,model:'offline',tariff:'fixed',corpus:'B',complete:true,r5:true,r6:true,
      unresolved:0,lastWriteIndex:2,operations,ledger:operations.map(({id,netMicros})=>({id,netMicros}))};
  });
  const check=(rows:BenchmarkRun[])=>reconcileBenchmark(manifest,rows);
  expect(check(runs)).toHaveLength(3);
  expect(check(runs)[1]).toMatchObject({totalMicros:30_000_000,afterWriteMicros:100_000,input:5500,output:220,
    model:1,auxiliary:1,searches:1});
  expect(()=>check(runs.slice(1))).toThrow();
  for(const change of [{id:runs[0].id},{sequence:14},{model:'another'},{tariff:'changed'},{corpus:'A'},
    {complete:false},{unresolved:1},{r5:false},{r6:false},{ledger:runs[1].ledger.slice(0,-1)}]) {
    expect(()=>check([runs[0],{...runs[1],...change},runs[2]])).toThrow();
  }
  const bad=structuredClone(runs);
  bad[1].ledger[2].netMicros++;
  expect(()=>check(bad)).toThrow('Unreconciled');
  bad[1].operations[2].netMicros++;
  expect(()=>check(bad)).toThrow('over budget');
  bad[1]=structuredClone(runs[1]);
  bad[1].operations[2].input=NaN;
  expect(()=>check(bad)).toThrow('Unreconciled');
  bad[1].operations[2].input=12_000_000;
  expect(()=>check(bad)).toThrow('over budget');
});

async function corpus() {
  const { site, category, inventory, protectedFields } = benchmark();
  const store = createMemorySessionStore(), owner = randomUUID(), artifacts = createMemoryArtifactStore(store);
  const run = { siteId: site, userId: randomUUID(), executionGeneration: 7 };
  const host = { run, artifacts, owner, redact: createRedactor() };
  const original = createSession({ executionEnvironment: 'cloud', objective: 'Update notes only' });
  await store.create(original, run);
  const session = (await store.claim(original.id, site, owner, 180))!;
  const active = async () => store.assertOwner(session.id, site, owner, 180);
  const initial = inventory.map(item => item.baseline);
  const current = initial.map(row => ({ ...row, description: `Note ${row.id}`, summary: 'Regenerated', updated_at: '2026-01-03T00:00:00Z' }));
  const call = { id: randomUUID(), name: 'tools', arguments: JSON.stringify({ name: 'record', action: 'call',
    args: JSON.stringify({ action: 'list', category_id: category, limit: 100 }) }) };
  const receipt = await persistResult({ ...host, sessionId: session.id, siteId: site, call,
    result: { ok: true, output: { success: true, name: 'record', result: { success: true,
      data: { total: initial.length, records: initial, offset: 0 } } } } });
  const artifact = JSON.parse(receipt.content).artifact.id;
  expect(await artifacts.readResult!(session.id, site, owner, 'different-operation', artifact)).toBeNull();
  const archived: Message[] = [...session.messages, { role: 'assistant', content: '', toolCalls: [call] }, receipt];
  const segment = await writeSegment(host, session.id, 0, archived, active);
  session.requirementMemory = { generation: 7, through: 3, callIds: [call.id], observations: [], segments: [segment!] };
  session.messages = [];
  const update = (rows: typeof current, failed = false) => {
    const id = randomUUID();
    const args = { action: 'bulk_update', items: rows.map(r => ({ record_id: r.id, content: r.description })) };
    const results = rows.map((r, index) => ({ index, record_id: r.id, success: !failed || index !== 0 }));
    session.messages.push({ role: 'assistant', content: '', toolCalls: [{ id, name: 'tools',
      arguments: JSON.stringify({ action: 'call', name: 'record', args: JSON.stringify(args) }) }] },
    { role: 'tool', toolCallId: id, requirementGeneration: 7, content: JSON.stringify({ ok: !failed,
      output: { name: 'record', success: !failed, results, result: { success: !failed, results } } }) });
  };
  const read = jest.fn(async () => ({ records: current, total: current.length, offset: 0 }));
  const verify = (extra: object = {}) => recordEvidence(session, host, { category_id: category, protected_fields: protectedFields, ...extra }, active, read);
  return { session, current, update, verify, read, category };
}

test('R4: exact ID sets from a truncated archived baseline and 99 routed confirmations, one fresh read', async () => {
  const f = await corpus();
  for (let i = 0; i < f.current.length; i += 25) f.update(f.current.slice(i, i + 25));
  const before = structuredClone(f.session);
  expect(await f.verify()).toMatchObject({ ok: true, output: { expected: 99, confirmedUnique: 99, persistedMatches: 99,
    changed: 0, missing: 0, unknownFields: 0, repeatedIds: 0, exceptions: [], receiptGenerations: [7] } });
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(f.read).toHaveBeenCalledWith(f.category);
  expect(f.session).toEqual(before);
  // No heuristic exemption for a field named summary.
  expect(await f.verify({ protected_fields: ['summary'] })).toMatchObject({ output: { changed: 99, nextOffset: 20 } });
});

test('R4: partial batch, duplicate, interruption, unexecuted item, protected value and membership conflict', async () => {
  const f = await corpus();
  f.update(f.current.slice(0, 3), true);
  f.update([f.current[1]]);
  f.update([f.current[3]]);
  f.session.messages.at(-1)!.content = JSON.stringify({ ok: false, error: { ambiguous: true } });
  f.update([f.current[4]]);
  f.session.messages.at(-1)!.content = JSON.stringify({ ok: false, error: { effectStarted: false } });
  f.current[1].data.local_price++;
  f.current[2].description = 'External edit';
  f.current.at(-1)!.id = randomUUID();
  const result = await f.verify();
  expect(result).toMatchObject({ output: { confirmedUnique: 2, persistedMatches: 1, repeatedIds: 1, missing: 97,
    failed: 1, unknown: 1, not_executed: 1, changed: 1, membershipChanges: 2 } });
  expect(JSON.stringify(result)).not.toContain('External edit');
  f.session.requirementMemory = undefined;
  expect(await f.verify()).toMatchObject({ output: { expected: null, missing: null, changed: null, persistedMatches: null } });
  await expect(f.verify({ site_id: randomUUID() })).rejects.toThrow();
});

test('R9: a Records projection cannot be invoked by a non-owner or with either screen blocked', () => {
  const access = { isAdmin: false, isSiteOwner: true, blockedScreens: [] };
  expect(canUseToolScreen('verify_record_updates', access)).toBe(true);
  expect(canUseToolScreen('verify_record_updates', { ...access, isAdmin: true, isSiteOwner: false })).toBe(false);
  for (const screen of ['records', 'requirements']) {
    expect(canUseToolScreen('verify_record_updates', { ...access, blockedScreens: [screen] })).toBe(false);
  }
});
