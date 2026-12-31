import { describe, expect, it } from '@jest/globals';
import {
  cloneRecoveryJson, MAX_RECOVERY_MESSAGES_BYTES, MAX_RECOVERY_EXECUTION_BYTES, MAX_RECOVERY_SNAPSHOT_BYTES, parseRecoveryCheckpoint,
  parseRecoveryExecution, parseRecoverySnapshot, RecoveryError,
} from '../assistant-recovery-schema';

const execution = { customTools: [], useSdkTools: true };
const snapshot = { version: 1, revision: '82b2dc7c-e6f4-4a59-a8bd-bfef1f099cfb', execution, messages: [], inFlight: false, respawnCount: 0 };

describe('lossless recovery serialization', () => {
  it('round trips every execution field and tool receipts without mutation or pruning', () => {
    const value = {
      ...execution,
      customTools: [{ type: 'function', function: { name: 'tool', parameters: { type: 'object' } } }],
      systemPrompt: 'Follow the instructions', agentType: 'copywriter', userPhone: '+15551234567',
      instanceNodeId: 'node', expectedResultsAmount: 2, contextString: 'Context',
      toolOverrides: { tool: { enabled: false } },
      selectedSkills: { skill_mode: 'required', skills: [{ slug: 'test', content: 'Skill', version: '1' }] },
      approvedImport: { url: 'https://example.com', sha256: 'a'.repeat(64), userId: 'user' },
      executionMode: 'direct', modelProfile: 'instance-assistant',
    };
    const frozen = parseRecoveryExecution(value);
    expect(frozen).toEqual(value);
    expect(frozen).not.toBe(value);
    expect(() => parseRecoveryExecution({ ...value, modelProfile: 'other/model' })).toThrow(RecoveryError);
    const checkpoint = { messages: [{ role: 'tool', tool_call_id: 'x', content: { success: true, receipt_id: 'posted' } }], continuation: { responseNodeIds: ['r1', 'r2'] } };
    expect(parseRecoveryCheckpoint(checkpoint)).toEqual(checkpoint);
  });

  it.each([
    () => 'function', undefined, Symbol('symbol'), BigInt(1), NaN, Infinity,
    new Date(), new Map(), new Set(), Buffer.from('secret'), /regexp/,
  ])('rejects a non-JSON value instead of coercing or losing it: %s', value => {
    expect(() => cloneRecoveryJson({ value }, MAX_RECOVERY_MESSAGES_BYTES)).toThrow(RecoveryError);
  });

  it('pins Ask effort and review policy without changing old snapshots', () => {
    const ask = {customTools:[],useSdkTools:false,executionMode:'direct'};
    expect(parseRecoveryExecution(ask)).toEqual(ask);
    const pinned = {...ask,reasoningEffort:'high',askReview:'v1'};
    expect(parseRecoveryExecution(pinned)).toEqual(pinned);
    expect(parseRecoveryExecution({...pinned,reasoningEffort:'astra-max'}).reasoningEffort).toBe('astra-max');
    for (const patch of [{reasoningEffort:'astra-ultra'}, {askReview:true}, {instanceNodeId:'node'}, {executionMode:'harness'}]) {
      expect(() => parseRecoveryExecution({...pinned,...patch})).toThrow(RecoveryError);
    }
  });

  it('rejects cycles, sparse arrays, symbol keys, nonenumerable fields, and getters without invoking them', () => {
    const cycle: any = {}; cycle.self = cycle;
    let getterCalled = false;
    const getter = Object.defineProperty({}, 'receipt', { enumerable: true, get: () => { getterCalled = true; return 'x'; } });
    const values = [cycle, Array(3), { [Symbol('receipt')]: 'hidden' }, Object.defineProperty({}, 'receipt', { value: 'hidden' }), getter];
    for (const value of values) expect(() => cloneRecoveryJson(value, MAX_RECOVERY_MESSAGES_BYTES)).toThrow(RecoveryError);
    expect(getterCalled).toBe(false);
  });

  it('rejects dangerously deep state without stack overflow', () => {
    let value: any = {};
    for (let i = 0; i < 70; i++) value = { value };
    expect(() => cloneRecoveryJson(value, MAX_RECOVERY_MESSAGES_BYTES)).toThrow(RecoveryError);
  });

  it('permits shared subobjects and preserves __proto__ as data without prototype pollution', () => {
    const shared = { receipt: 'id' };
    expect(cloneRecoveryJson([shared, shared], 100)).toEqual([shared, shared]);
    const value = JSON.parse('{"__proto__":{"polluted":true}}');
    const cloned = cloneRecoveryJson(value, 100);
    expect(JSON.stringify(cloned)).toBe(JSON.stringify(value));
    expect(({} as any).polluted).toBeUndefined();
  });

  it.each([
    'data:image/png;base64,AAAA', 'prefix DATA:application/json,receipt', '{"image":"data:image/png;base64,AA"}',
    '![attachment](data:;BASE64,AA==)', 'url(data:,percent%20encoded)', 'data:text/plain,',
    'data:;charset=utf-8,hello', 'url("data:image/svg+xml;utf8,%3Csvg%3E")',
    '<a href="data:application/vnd.example+json;version=2;BASE64,e30=">',
    JSON.stringify({ link: 'data:image/svg+xml;name="vector image";charset=utf-8,%3Csvg%3E' }),
  ])('rejects data URLs in receipt text and keys: %s', value => {
    expect(() => parseRecoveryCheckpoint({ messages: [{ role: 'tool', content: value }] })).toThrow(RecoveryError);
    expect(() => parseRecoveryCheckpoint({ messages: [{ [value]: 'attachment' }] })).toThrow(RecoveryError);
  });

  it('permits ordinary data: text in instructions, code, and property names', () => {
    const code = 'const {data:rows,error}=await query(); return {data:rows.map(f),count:rows.length};';
    const value = { messages: [{ role: 'system', content: 'Return data: value. Type { data: Record<string, unknown> }', 'data:': 'not an inline URI' },
      { role: 'tool', content: JSON.stringify({ code, [code]: 'query', schema: 'type Result = { data:string; count:number }' }) }] };
    expect(parseRecoveryCheckpoint(value)).toEqual(value);
    expect(parseRecoverySnapshot({ ...snapshot, ...value, interruptionContext: code }).messages).toEqual(value.messages);
  });

  it('preserves streaming provider thought signatures and omitted optional message properties', () => {
    const value = { messages: [{ role: 'assistant', content: null, tool_calls: [{
      id: 'call', type: 'function', function: { name: 'publish', arguments: '{}' },
      extra_content: { google: { thought_signature: 'opaque-base64-signature' } },
    }] }, { role: 'tool', tool_call_id: 'call', name: 'publish', content: '{"post_id":"once"}' }] };
    expect(parseRecoveryCheckpoint(value)).toEqual(value);
  });

  it('uses a 2 MiB byte cap, never a character cap or lossy truncation', () => {
    expect(MAX_RECOVERY_MESSAGES_BYTES).toBe(2 * 1024 * 1024);
    const exact = ['x'.repeat(MAX_RECOVERY_MESSAGES_BYTES - 4)];
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(MAX_RECOVERY_MESSAGES_BYTES);
    expect(parseRecoveryCheckpoint({ messages: exact }).messages).toEqual(exact);
    expect(() => parseRecoveryCheckpoint({ messages: ['x'.repeat(MAX_RECOVERY_MESSAGES_BYTES - 3)] })).toThrow(RecoveryError);
    expect(() => parseRecoveryCheckpoint({ messages: ['界'.repeat(Math.ceil(MAX_RECOVERY_MESSAGES_BYTES / 3))] })).toThrow(RecoveryError);
  });

  it('retains successful tool receipts when the transcript crosses the former 512 KiB limit', () => {
    const messages = [
      { role: 'user', content: 'Review the requirement status' },
      { role: 'tool', tool_call_id: 'earlier', content: 'h'.repeat(262_000) },
      { role: 'assistant', content: null, tool_calls: [{ id: 'status', type: 'function', function: { name: 'requirement_status', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'status', content: JSON.stringify({ success: true, result: 's'.repeat(320_000) }) },
    ];
    expect(Buffer.byteLength(JSON.stringify(messages))).toBeGreaterThan(512 * 1024);
    expect(parseRecoveryCheckpoint({ messages }).messages).toEqual(messages);
    expect(parseRecoverySnapshot({ ...snapshot, messages }).messages).toEqual(messages);
  });

  it('keeps the execution budget at 512 KiB and admits a full transcript with separate execution headroom', () => {
    expect(MAX_RECOVERY_EXECUTION_BYTES).toBe(512 * 1024);
    const overhead = Buffer.byteLength(JSON.stringify({ ...execution, systemPrompt: '' }));
    const fullExecution = { ...execution, systemPrompt: 'p'.repeat(MAX_RECOVERY_EXECUTION_BYTES - overhead) };
    const messages = ['x'.repeat(MAX_RECOVERY_MESSAGES_BYTES - 4)];
    const value = { ...snapshot, execution: fullExecution, messages };
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThan(MAX_RECOVERY_SNAPSHOT_BYTES);
    expect(MAX_RECOVERY_SNAPSHOT_BYTES).toBeLessThan(4 * 1024 * 1024);
    expect(parseRecoverySnapshot(value)).toEqual(value);
    expect(() => parseRecoveryExecution({ ...fullExecution, systemPrompt: fullExecution.systemPrompt + 'x' })).toThrow(RecoveryError);
  });

  it.each([
    {}, { ...execution, customTools: {} }, { ...execution, useSdkTools: 'true' },
    { ...execution, expectedResultsAmount: 0 }, { ...execution, expectedResultsAmount: 1.5 },
    { ...execution, instanceNodeId: '' }, { ...execution, toolOverrides: [] },
    { ...execution, selectedSkills: { content: undefined } },
    { ...execution, customTools: [{ execute: () => null }] },
    { ...execution, unknownOption: true },
    { ...execution, executionMode: 'automatic' }, { ...execution, executionMode: null },
  ])('rejects malformed execution %j', value => {
    expect(() => parseRecoveryExecution(value)).toThrow(RecoveryError);
  });

  it('preserves explicit plan intent and leaves legacy snapshots unmodified', () => {
    expect(parseRecoveryExecution({ ...execution, executionMode: 'harness' })).toEqual({ ...execution, executionMode: 'harness' });
    expect(parseRecoveryExecution(execution)).not.toHaveProperty('executionMode');
  });

  it.each([
    { ...snapshot, revision: undefined }, { ...snapshot, revision: 'invalid' },
    { ...snapshot, version: 2 }, { ...snapshot, inFlight: 'false' },
    { ...snapshot, respawnCount: -1 }, { ...snapshot, respawnCount: 0.5 },
    { ...snapshot, messages: null }, { ...snapshot, lease_token: '' },
    { ...snapshot, nodeFingerprint: 'a'.repeat(64) },
    { ...snapshot, execution: { ...execution, instanceNodeId: 'node' } },
    { ...snapshot, continuation: { responseNodeIds: ['a', 'a'] } },
    { ...snapshot, continuation: { responseNodeIds: [null] } },
    { ...snapshot, continuation: { responseNodeIds: [], extra: true } },
    { ...snapshot, legacy: true },
    { ...snapshot, lastActivityAt: 'invalid' }, { ...snapshot, inFlightSince: null },
    { ...snapshot, inFlightKind: 'other' },
    { ...snapshot, conversationOnly: false }, { ...snapshot, conversationOnly: 'true' },
    { ...snapshot, conversationOnly: true, inFlightKind: 'plan' },
    { ...snapshot, interruptionContext: 'x'.repeat(24 * 1024 + 1) },
    { ...snapshot, toolObservations: [{}] },
    { ...snapshot, toolObservations: Array(9).fill({ name: 'tool', args: '{}', outcome: 'unknown', observedAt: '2026-10-03T00:00:00Z' }) },
  ])('rejects malformed persisted snapshot %j', value => {
    expect(() => parseRecoverySnapshot(value)).toThrow(RecoveryError);
  });

  it('supports valid node fingerprints and UUID leases while allowing count-limit checks at claim time', () => {
    const value = {
      ...snapshot, execution: { ...execution, instanceNodeId: 'node' },
      nodeFingerprint: 'f'.repeat(64), lease_token: 'a599c3ec-cbbe-4078-829f-3beff8bb8c7f', respawnCount: 2,
    };
    expect(parseRecoverySnapshot(value)).toEqual(value);
  });

  it('round trips bounded interrupted-turn evidence and accepts older snapshots', () => {
    const value = { ...snapshot, inFlight: true, inFlightSince: '2026-10-03T00:00:00Z',
      lastActivityAt: '2026-10-03T00:01:00Z', inFlightKind: 'turn', interruptionContext: 'Inspect current state',
      toolObservations: [{ name: 'content', args: '{"id":"draft-1"}', outcome: 'returned', result: '{}', observedAt: '2026-10-03T00:01:00Z' }] };
    expect(parseRecoverySnapshot(value)).toEqual(value);
    expect(parseRecoverySnapshot(snapshot)).toEqual(snapshot);
    expect(parseRecoverySnapshot({ ...snapshot, conversationOnly: true }).conversationOnly).toBe(true);
  });

  it('validates same-run recovery markers and does not revive a malformed permit', () => {
    const handoff = { ...snapshot, settledRecovery: 'evidence_only', settledTurnPending: true };
    const permit = { ...snapshot, inFlight: true, inFlightKind: 'turn', retryNotBefore: new Date().toISOString(),
      stepRetry: { stepId: 'step-turn', state: 'permitted' } };
    expect(parseRecoverySnapshot(handoff)).toEqual(handoff);
    expect(parseRecoverySnapshot(permit)).toEqual(permit);
    const window = { startedAt: Date.now(), attempt: 8, explanationOnly: true };
    const withWindow = (provider: unknown) => ({ ...permit, stepRetry: { ...permit.stepRetry, provider } });
    expect(parseRecoverySnapshot(withWindow(window))).toEqual(withWindow(window));
    for (const bad of [null, {}, { ...window, attempt: 0 }, { ...window, attempt: 9 }, { ...window, startedAt: -1 },
      { ...window, attempt: 2.5 }, { ...window, explanationOnly: false }, { ...window, extra: 'unknown' }]) {
      expect(() => parseRecoverySnapshot(withWindow(bad))).toThrow(RecoveryError);
    }
    const { retryNotBefore: _deadline, ...withoutDeadline } = permit;
    for (const bad of [withoutDeadline, { ...permit, inFlight: false }, { ...permit, inFlightKind: 'plan' },
      { ...permit, stepRetry: { stepId: 'x'.repeat(201), state: 'consumed' } },
      { ...permit, stepRetry: { stepId: 'step-turn', state: 'reusable' } },
      { ...handoff, settledRecovery: true }, { ...handoff, inFlight: true },
      { ...snapshot, settledTurnPending: true }, { ...snapshot, restrictedTurnEvidence: false }]) {
      expect(() => parseRecoverySnapshot(bad)).toThrow(RecoveryError);
    }
  });

  it('validates semantic effect metadata and upgrades old tool receipts without rewriting them', () => {
    const old = { ...snapshot, messages: [{ role: 'tool', content: JSON.stringify({ success: false,
      name: 'publish', code: 'TOOL_OUTCOME_UNKNOWN', automatic_retry: false }) }] };
    const parsed = parseRecoverySnapshot(old);
    expect(parsed).toMatchObject({ uncertainToolEffect: true, restrictedTurnEvidence: true });
    expect(parsed.messages).toEqual(old.messages);
    expect(old).not.toHaveProperty('uncertainToolEffect');
    const returned = { name: 'tools', args: '{}', observedAt: new Date().toISOString(), outcome: 'returned' };
    for (const invalid of [{ ...snapshot, uncertainToolEffect: false }, { ...snapshot, uncertainToolEffect: 'true' },
      { ...snapshot, toolObservations: [{ ...returned, reportedUnknownEffect: 'false' }] },
      { ...snapshot, toolObservations: [{ ...returned, reportedUnknownEffect: false, outcome: 'unknown' }] }]) {
      expect(() => parseRecoverySnapshot(invalid)).toThrow(RecoveryError);
    }
  });
});

it('retains the account ceiling during interactive recovery and rejects malformed or background substitutions', () => {
  const bound = { ...execution, connectorIdHint: 'abcd0000-0000-4000-8000-000000000001', callerSource: 'interactive' };
  expect(parseRecoveryExecution(bound)).toEqual(bound);
  expect(() => parseRecoveryExecution({ ...bound, callerSource: 'background' })).toThrow(RecoveryError);
  expect(() => parseRecoveryExecution({ ...bound, connectorIdHint: '' })).toThrow(RecoveryError);
});

it('restores bulk lead admission only for a verified interactive single-turn execution', () => {
  const bound = { ...execution, callerSource: 'interactive', leadBulkUserSession: true };
  expect(parseRecoveryExecution(bound)).toEqual(bound);
  for (const override of [{ callerSource: 'background' }, { leadBulkUserSession: 'true' },
    { instanceNodeId: 'node' }, { expectedResultsAmount: 2 }]) {
    expect(() => parseRecoveryExecution({ ...bound, ...override })).toThrow(RecoveryError);
  }
  expect(parseRecoveryExecution(execution).leadBulkUserSession).toBeUndefined();
});


it('restores catalog read admission only for the original interactive single-result user session', () => {
  const bound = { ...execution, callerSource:'interactive', catalogUserSession:true };
  expect(parseRecoveryExecution(bound)).toEqual(bound);
  for(const patch of [{callerSource:'background'},{catalogUserSession:'true'},{instanceNodeId:'node'},{expectedResultsAmount:2}]) {
    expect(()=>parseRecoveryExecution({...bound,...patch})).toThrow(RecoveryError);
  }
  expect(parseRecoveryExecution(execution).catalogUserSession).toBeUndefined();
});
