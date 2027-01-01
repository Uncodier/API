import { randomBytes, randomUUID } from 'node:crypto';
import { withToolInvocation } from '../../tool-invocation';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { beginTestTurn, execution, recoveryDatabase, scope as action, seedRecoveryNodes } from '../test-support/assistant-recovery-fixture';
import { MAX_RECOVERY_MESSAGES_BYTES, MAX_RECOVERY_RESPAWNS } from '../assistant-recovery-schema';

let database: ReturnType<typeof recoveryDatabase>;
let scope: typeof action;
const archive = jest.fn<(name: string, args: any) => Promise<any>>();
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({
  supabaseAdmin: { from: (table: string) => database.from(table), rpc: archive },
}));
let recovery: typeof import('../assistant-recovery');
beforeAll(async () => { recovery = await import('../assistant-recovery'); });
beforeEach(() => { scope = action; database = recoveryDatabase(); archive.mockReset(); });

async function enter(messages?: unknown[]) {
  scope = await beginTestTurn(recovery, database, messages);
}

const receipts = [
  { role: 'user', content: 'Publish the image' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'publish', arguments: '{"text":"hello"}' } }] },
  { role: 'tool', tool_call_id: 'call-1', content: '{"success":true,"post_id":"posted-once"}' },
];

describe('single-use retry permits for the same rejected step', () => {
  const id = 'step-rejected';
  async function begin(frozen = execution) {
    await recovery.initializeAssistantRecovery(scope, frozen);
    await enter(receipts);
    database.queries.length = 0;
  }

  it('does not admit crash redelivery; reconciles an exact retry permit and consumes it just once', async () => {
    await begin({ ...execution, callerSource: 'interactive', catalogUserSession: true, connectorIdHint: randomUUID() });
    expect(await recovery.consumeAssistantStepRetry(scope, id)).toBe('unavailable');
    const original = database.snapshot().revision;
    database.beforeUpdate = () => { throw new Error('request lost before commit'); };
    expect(await recovery.permitAssistantStepRetry(scope, id, Date.now())).toBe(true);
    expect(database.writes()[1]).toEqual(database.writes()[0]);
    expect(database.writes()[0].filters).toEqual(expect.arrayContaining([
      { column: 'details->assistant_recovery->>revision', value: original, operator: 'eq' },
      { column: 'details->assistant_recovery->>respawnCount', value: '0', operator: 'eq' },
      { column: 'details->assistant_recovery->>lease_token', value: null, operator: 'is' },
    ]));
    expect(await recovery.permitAssistantStepRetry(scope, id, Date.now())).toBe(false);
    expect(await recovery.consumeAssistantStepRetry(scope, 'a-different-step')).toBe('unavailable');
    await expect(recovery.consumeAssistantStepRetry({ ...scope, generation: 1 }, id)).rejects.toMatchObject({ code: 'conflict' });
    database.afterUpdate = () => { throw new Error('response lost after commit'); };
    expect(await recovery.consumeAssistantStepRetry(scope, id)).toBe('consumed');
    expect(await recovery.consumeAssistantStepRetry(scope, id)).toBe('unavailable');
    expect(await recovery.permitAssistantStepRetry(scope, 'step-new', Date.now())).toBe(false);
    expect(database.snapshot()).toMatchObject({ inFlight: true, inFlightKind: 'turn', messages: receipts, respawnCount: 0 });
    expect(database.snapshot().retryNotBefore).toBeUndefined();
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
    expect(database.snapshot().stepRetry).toBeUndefined();
  });

  it('binds every renewal to the spent ordinal, original step, window and explanation restriction', async () => {
    await begin();
    const now = Date.now();
    const first = { startedAt: now, attempt: 1, explanationOnly: true as const };
    const next = { ...first, attempt: 2 };
    expect(await recovery.permitAssistantStepRetry(scope, id, now, next)).toBe(false);
    expect(await recovery.permitAssistantStepRetry(scope, id, now, first)).toBe(true);
    expect(await recovery.permitAssistantStepRetry(scope, id, now, next)).toBe(false);
    expect(await recovery.consumeAssistantStepRetry(scope, id, 1)).toEqual({ provider: first });
    for (const invalid of [first, { ...next, attempt: 3 }, { ...next, startedAt: now + 1 }, { startedAt: now, attempt: 2 }]) {
      expect(await recovery.permitAssistantStepRetry(scope, id, now, invalid)).toBe(false);
    }
    expect(await recovery.permitAssistantStepRetry(scope, 'foreign', now, next)).toBe(false);
    expect(await recovery.permitAssistantStepRetry(scope, id, now, next)).toBe(true);
    expect(await recovery.consumeAssistantStepRetry(scope, id, 1)).toBe('unavailable');
    expect(await recovery.consumeAssistantStepRetry(scope, id, 2)).toEqual({ provider: next });
    expect(await recovery.consumeAssistantStepRetry(scope, id, 2)).toBe('unavailable');
  });

  it('honors provider deadlines in the executing step and maintenance without releasing in-flight ownership', async () => {
    await begin();
    const now = Date.now(), future = now + 2 * 3600000;
    expect(await recovery.permitAssistantStepRetry(scope, id, future)).toBe(true);
    expect(database.snapshot().lastActivityAt).toBe(new Date(future).toISOString()); // legacy pause RPC checks activity
    const revision = database.snapshot().revision;
    expect(await recovery.consumeAssistantStepRetry(scope, id)).toEqual({ waitUntil:future });
    expect(await recovery.consumeAssistantStepRetry(scope, 'foreign-step')).toBe('unavailable');
    expect(database.snapshot().revision).toBe(revision);
    await expect(recovery.claimAssistantRecovery(scope, { allowStaleInFlight: true })).rejects.toMatchObject({ code: 'in_flight' });
    await expect(recovery.recoverSettledAssistantTurn(scope)).resolves.toEqual({ status: 'unconfirmed' });
    const effect = jest.fn(async () => ({}));
    await expect(recovery.runAssistantRecoveryTool(scope, 'send', {}, effect)).rejects.toMatchObject({ code: 'inactive' });
    expect(effect).not.toHaveBeenCalled();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(future);
    try {
      // The first post-deadline delivery races another worker. Only a confirmed
      // consume may run; never rebase the losing write over a consumed marker.
      const results = await Promise.allSettled([recovery.consumeAssistantStepRetry(scope, id), recovery.consumeAssistantStepRetry(scope, id)]);
      expect(results.filter(r => r.status === 'fulfilled' && r.value === 'consumed')).toHaveLength(1);
    } finally { clock.mockRestore(); }
  });

  it.each(['plan', 'legacy', 'unknown', 'threw', 'returned', 'multi', 'node', 'empty', 'missing observations'])('refuses a permit for %s', async kind => {
    await begin(kind === 'node' ? seedRecoveryNodes(database) : execution);
    const s = database.snapshot();
    if (kind === 'plan' || kind === 'legacy') { delete s.turnId; scope=action; }
    if (kind === 'plan') s.inFlightKind = 'plan';
    if (kind === 'legacy') delete s.inFlightKind;
    if (kind === 'multi') s.execution.expectedResultsAmount = 2;
    if (kind === 'empty') s.messages = [];
    if (kind === 'missing observations') delete s.toolObservations;
    if (['unknown', 'threw', 'returned'].includes(kind)) s.toolObservations = [{ name: 'send', args: '{}', observedAt: new Date().toISOString(), outcome: kind }];
    expect(await recovery.permitAssistantStepRetry(scope, id, Date.now())).toBe(false);
    expect(database.writes()).toHaveLength(0);
    expect(database.snapshot().inFlight).toBe(true);
  });

  it('refuses invalid deadlines and unconfirmed storage; no permit means no retry', async () => {
    await begin();
    for (const bad of [Infinity, NaN, -1, Date.now() + 2 * 86400000]) {
      await expect(recovery.permitAssistantStepRetry(scope, id, bad)).rejects.toMatchObject({ code: 'invalid_state' });
    }
    database.beforeQuery = q => { database.error = q.update ? { message: 'unavailable' } : undefined; };
    await expect(recovery.permitAssistantStepRetry(scope, id, Date.now())).rejects.toMatchObject({ code: 'storage_unavailable' });
    expect(await recovery.consumeAssistantStepRetry(scope, id)).toBe('unavailable');
    expect(database.snapshot().stepRetry).toBeUndefined();
  });

  it.each(['cancelled', 'lease', 'generation', 'revision', 'newer action'])('rejects a %s race at consume without running', async changed => {
    await begin();
    await recovery.permitAssistantStepRetry(scope, id, Date.now());
    database.beforeUpdate = () => {
      if (changed === 'cancelled') database.action().details.status = 'cancelled';
      if (changed === 'lease') database.snapshot().lease_token = randomUUID();
      if (changed === 'revision') database.snapshot().revision = randomUUID();
      if (changed === 'generation') database.snapshot().respawnCount++;
      if (changed === 'newer action') database.tables.instance_logs.push({ ...database.action(), id: 'new', created_at: '2099-01-01' });
    };
    await expect(recovery.consumeAssistantStepRetry(scope, id)).rejects.toBeInstanceOf(recovery.RecoveryError);
    expect(database.writes()).toHaveLength(2);
  });
});
async function ready() {
  await recovery.initializeAssistantRecovery(scope, execution);
  await recovery.checkpointAssistantRecovery(scope, { messages: receipts, continuation: { responseNodeIds: ['response-1'] } });
}

describe('exact checkpoint persistence', () => {
  beforeEach(async () => {
    await ready();
    await enter(receipts);
    database.queries.length = 0;
  });

  it('A9: deduplicates a call ID through recovery, never a fresh call with the same query', async () => {
    const debit = jest.fn(async () => ({ success: true, results: [] }));
    const id=randomUUID();
    const search = (query: string, call=id) => withToolInvocation(call,()=>recovery.runAssistantRecoveryTool(scope, 'webSearch', { query, thought_process: randomUUID() }, debit));
    expect(await search(' prices ')).toMatchObject({ success: true });
    for (let i = 0; i < 24; i++) {
      await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
      await enter(receipts);
      expect(await search('prices')).toMatchObject({ executed: false, code: 'TOOL_CALL_ALREADY_EXECUTED',previous_outcome:'confirmed' });
    }
    expect(debit).toHaveBeenCalledTimes(1);
    expect(await search('prices',randomUUID())).toMatchObject({ success: true });
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
    const { resumeToken } = await recovery.claimAssistantRecovery(action);
    const loaded = await recovery.loadAssistantRecovery(action, resumeToken);
    const resumed = await beginTestTurn(recovery,database,receipts,{ ...action, generation: loaded.respawnCount });
    expect(await withToolInvocation(id,()=>recovery.runAssistantRecoveryTool(resumed, 'webSearch', { query: 'prices' }, debit)))
      .toMatchObject({ executed: false, code: 'TOOL_CALL_ALREADY_EXECUTED' });
    expect(debit).toHaveBeenCalledTimes(2);
    const fresh = { ...action, userMessageLogId: randomUUID() };
    database.tables.instance_logs.push({ ...database.action(), id: fresh.userMessageLogId, created_at: '2099-01-01', details: {status: 'running'} });
    await recovery.initializeAssistantRecovery(fresh, execution);
    const next = await beginTestTurn(recovery,database,undefined,fresh);
    await withToolInvocation(id,()=>recovery.runAssistantRecoveryTool(next, 'webSearch', { query: 'prices' }, debit));
    expect(debit).toHaveBeenCalledTimes(3);
  });

  it('never rebills an unconfirmed search after its observation has aged out', async () => {
    const dispatch = jest.fn(async () => { throw Error('HTTP 422'); });
    const run = () => recovery.runAssistantRecoveryTool(scope, 'webSearch', { query: 'prices' }, dispatch);
    await expect(run()).rejects.toThrow('HTTP 422');
    for (let i = 0; i < 9; i++) await recovery.runAssistantRecoveryTool(scope, 'read', {}, async () => ({}));
    expect(await run()).toMatchObject({ code: 'TOOL_CALL_ALREADY_EXECUTED',previous_outcome:'unknown',executed: false });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('resends only the identical guarded write when the first request failed before commit', async () => {
    const messages = [{ role: 'assistant', content: 'original reply' }];
    const originalOwner = { ...scope };
    const revision = database.snapshot().revision;
    database.beforeUpdate = () => {
      messages[0].content = 'mutated after dispatch';
      originalOwner.userMessageLogId = 'different-owner';
      throw new Error('transport unavailable');
    };
    await recovery.checkpointAssistantRecovery(originalOwner, { messages });
    const [first, second] = database.writes();
    expect(database.writes()).toHaveLength(2);
    expect(second).toEqual(first); // same body, revision, activity time, scope and filters
    expect(second.filters).toEqual(expect.arrayContaining([
      { column: 'details->assistant_recovery->>revision', value: revision, operator: 'eq' },
      { column: 'details->assistant_recovery->>respawnCount', value: '0', operator: 'eq' },
      { column: 'details->assistant_recovery->>lease_token', value: null, operator: 'is' },
    ]));
    expect(database.snapshot().messages[0].content).toBe('original reply');
  });

  it('A2: hands off the reconciled revision once, never rebasing an old continuation over fresh work',async()=>{
    database.afterUpdate = () => { throw Error('lost reply'); };
    const confirmed=jest.fn();
    await expect(recovery.checkpointAssistantRecovery(scope,{messages:receipts},confirmed)).resolves.toBe('saved');
    const revision=database.snapshot().revision;
    expect(confirmed.mock.calls).toEqual([[revision]]);
    const claims=await Promise.allSettled([1,2].map(()=>recovery.markAssistantRecoveryInFlight(action,receipts,'turn',revision)));
    expect(claims.filter(x=>x.status==='fulfilled')).toHaveLength(1);
    const winner=claims.find(x=>x.status==='fulfilled');
    if (!winner || typeof winner.value !== 'object') throw Error('Missing turn permit');
    const next=[...receipts,{role:'assistant',content:'New confirmed turn'}];
    await expect(recovery.checkpointAssistantRecovery(scope,{messages:receipts})).rejects.toMatchObject({code:'superseded'});
    await recovery.checkpointAssistantRecovery({...action,turnId:winner.value.turnId},{messages:next},confirmed);
    await expect(recovery.markAssistantRecoveryInFlight(action,receipts,'turn',revision)).rejects.toMatchObject({code:'superseded'});
    await expect(recovery.markAssistantRecoveryInFlight(action,receipts)).rejects.toMatchObject({code:'superseded'});
    await expect(recovery.checkpointAssistantRecovery(action,{messages:receipts})).rejects.toMatchObject({code:'superseded'});
    await expect(recovery.checkpointAssistantRecovery(scope,{messages:receipts},confirmed)).rejects.toMatchObject({code:'superseded'});
    expect(database.snapshot().messages).toEqual(next);
    expect(confirmed).toHaveBeenCalledTimes(2);
  });

  it('recognizes an exact commit despite losing its response', async () => {
    database.afterUpdate = () => { throw new Error('connection lost'); };
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: receipts })).resolves.toBe('saved');
    expect(database.writes()).toHaveLength(1);
    expect(database.snapshot().inFlight).toBe(false);
  });

  it('sanitizes persistent write errors after exactly two attempts and retains old evidence', async () => {
    const previous = database.snapshot();
    database.beforeQuery = q => { database.error = q.update ? { message: 'private fault' } : undefined; };
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: [] })).rejects.toEqual(new recovery.RecoveryError('storage_unavailable'));
    expect(database.writes()).toHaveLength(2);
    expect(database.snapshot()).toEqual(previous);
  });

  it('does not resend when the first write cannot be reconciled', async () => {
    database.afterUpdate = () => { database.throwError = true; throw new Error('connection lost'); };
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: receipts })).rejects.toMatchObject({ code: 'storage_unavailable' });
    expect(database.writes()).toHaveLength(1);
  });

  it.each(['revision', 'status', 'lease', 'latest'])('does not rebase across a changed %s after an ambiguous write', async change => {
    database.beforeUpdate = () => {
      if (change === 'revision') database.snapshot().revision = randomUUID();
      if (change === 'status') database.action().details.status = 'cancelled';
      if (change === 'lease') database.snapshot().lease_token = randomUUID();
      if (change === 'latest') database.tables.instance_logs.push({ ...database.action(), id: 'new', created_at: '2026-10-01' });
      throw new Error('write failed');
    };
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: [] })).rejects.toMatchObject({ code: 'superseded' });
    expect(database.writes()).toHaveLength(1);
    expect(database.snapshot().inFlight).toBe(true);
  });

  it('does not confirm validation settlement if a newer revision wins the pause CAS', async () => {
    database.beforeUpdate = () => { database.snapshot().revision = randomUUID(); };
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: [null, undefined] })).rejects.toMatchObject({ code: 'superseded' });
    expect(database.action().details.status).toBe('running');
    expect(database.writes()).toHaveLength(1);
  });

  it('acknowledges a validation pause even when its response was lost and only the readback succeeds', async () => {
    database.afterUpdate = () => { throw new Error('connection lost'); };
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: [undefined] })).resolves.toBe('paused');
    expect(database.writes()).toHaveLength(1);
    expect(database.action().details.status).toBe('paused');
    expect(database.snapshot().messages).toEqual(receipts);
  });

  it('distinguishes pre-write database failure from already-invalid stored state', async () => {
    database.error = { message: 'private fault' };
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: [] })).rejects.toMatchObject({ code: 'storage_unavailable' });
    database.error = undefined;
    database.snapshot().revision = 'invalid';
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: [] })).rejects.toMatchObject({ code: 'invalid_state' });
    expect(database.writes()).toHaveLength(0);
  });
});

describe('settled same-run turn continuation', () => {
  const continuation = { responseNodeIds: ['response-1'] };
  async function begin(frozen = execution, messages: unknown[] = receipts) {
    await recovery.initializeAssistantRecovery(scope, frozen);
    await recovery.checkpointAssistantRecovery(scope, { messages, continuation });
    await enter(messages);
    database.queries.length = 0;
  }

  it('reconciles only the original write, returns exact prior messages, and merges only this action’s observations', async () => {
    await begin();
    database.snapshot().interruptionContext = 'Earlier observation: draft-7';
    await recovery.runAssistantRecoveryTool(scope, 'content', { action: 'inspect' }, async () => ({ observed_id: 'draft-8' }));
    database.tables.instance_logs.push({ id: 'other-tool', instance_id: scope.instanceId, site_id: scope.siteId,
      created_at: new Date().toISOString(), log_type: 'tool_call', tool_name: 'send', tool_result: { note: 'unrelated-sibling' } });
    database.queries.length = 0;
    const caller = { ...scope };
    database.beforeUpdate = () => { caller.userMessageLogId = 'different-action'; throw new Error('write not delivered'); };
    database.afterUpdate = () => { throw new Error('commit acknowledgement lost'); };
    const out = await recovery.recoverSettledAssistantTurn(caller);
    expect(out).toEqual({ status: 'ready', revision:database.snapshot().revision, messages: receipts, continuation, evidenceOnly: false, interruptionContext: expect.any(String) });
    expect(database.writes()).toHaveLength(2);
    expect(database.writes()[1]).toEqual(database.writes()[0]);
    const snapshot = database.snapshot();
    expect(snapshot).toMatchObject({ inFlight: false, settledRecovery: 'context', respawnCount: 0, messages: receipts, continuation });
    expect(snapshot.toolObservations).toBeUndefined();
    expect(snapshot.interruptionContext).toContain('draft-7');
    expect(snapshot.interruptionContext).toContain('draft-8');
    expect(snapshot.interruptionContext).not.toContain('unrelated-sibling');
    expect(database.queries.some(q => q.columns?.includes('tool_result'))).toBe(false);
    // A prepared handoff is not a completed turn for a cron takeover. The next
    // begin can clear observations without losing the merged untrusted context.
    await expect(recovery.claimAssistantRecovery(scope, { allowStaleInFlight: true })).rejects.toMatchObject({ code: 'in_flight' });
    await enter(receipts);
    expect(database.snapshot().interruptionContext).toBe(snapshot.interruptionContext);
    expect(await recovery.permitAssistantStepRetry(scope, 'another-step', Date.now())).toBe(false);
    expect(await recovery.recoverSettledAssistantTurn(scope)).toEqual({ status: 'paused' });
    // A later incomplete-turn respawn may still occur after a complete native
    // checkpoint, but cannot reset the per-action recovery budget.
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
    const claim = await recovery.claimAssistantRecovery(action);
    expect((await recovery.loadAssistantRecovery(action, claim.resumeToken)).settledRecovery).toBe('context');
    const next = await beginTestTurn(recovery,database,receipts,{ ...action, generation: 1 });
    expect(await recovery.recoverSettledAssistantTurn(next)).toEqual({ status: 'paused' });
  });

  it('does not release or disclose a checkpoint if reconciliation is unavailable', async () => {
    await begin();
    database.afterUpdate = () => { database.throwError = true; };
    expect(await recovery.recoverSettledAssistantTurn(scope)).toEqual({ status: 'unconfirmed' });
    expect(database.writes()).toHaveLength(1);
  });

  it('does not re-open a paused turn or disclose it to a stale generation', async () => {
    await begin();
    database.action().details.status = 'paused';
    expect(await recovery.recoverSettledAssistantTurn(scope)).toEqual({ status: 'paused' });
    database.action().details.recovery_pause_reason = 'checkpoint_rejected';
    expect(await recovery.recoverSettledAssistantTurn(scope)).toEqual({ status: 'checkpoint_rejected' });
    expect(await recovery.recoverSettledAssistantTurn({ ...scope, generation: 1 })).toEqual({ status: 'superseded' });
    expect(database.writes()).toHaveLength(0);
  });

  it.each(['cancelled', 'superseded', 'lease', 'revision', 'generation'])('does not expose a checkpoint across a %s race', async changed => {
    await begin();
    database.beforeUpdate = () => {
      if (changed === 'cancelled') database.action().details.status = 'cancelled';
      if (changed === 'superseded') database.tables.instance_logs.push({ ...database.action(), id: 'another', created_at: '2099-01-01' });
      if (changed === 'lease') database.snapshot().lease_token = randomUUID();
      if (changed === 'revision') database.snapshot().revision = randomUUID();
      if (changed === 'generation') database.snapshot().respawnCount++;
    };
    expect(await recovery.recoverSettledAssistantTurn(scope)).toEqual({ status: 'superseded' });
    expect(database.writes()).toHaveLength(1);
  });

  it.each(['siteId', 'userId', 'userMessageLogId', 'instanceId', 'generation'] as const)('requires exact %s before reading a transcript', async key => {
    await begin();
    expect(await recovery.recoverSettledAssistantTurn({ ...scope, [key]: key === 'generation' ? 1 : 'foreign' })).toEqual({ status: 'superseded' });
    expect(database.writes()).toHaveLength(0);
  });

  it.each(['not in flight', 'plan', 'unknown kind', 'missing evidence', 'empty', 'invalid'])('does not reconstruct or release a %s checkpoint', async kind => {
    await begin();
    const s = database.snapshot();
    if (kind === 'not in flight') s.inFlight = false;
    if (kind === 'plan') s.inFlightKind = 'plan';
    if (kind === 'unknown kind') delete s.inFlightKind;
    if (kind === 'missing evidence') delete s.toolObservations;
    if (kind === 'empty') s.messages = [];
    if (kind === 'invalid') s.messages = 'not an array';
    expect(await recovery.recoverSettledAssistantTurn(scope)).toEqual({ status: 'unconfirmed' });
    expect(database.writes()).toHaveLength(0);
  });

  it('stores Retry-After before reporting ready; neither cron nor an early begin can skip it', async () => {
    await begin();
    const deadline = Date.now() + 30000;
    expect(await recovery.recoverSettledAssistantTurn(scope, Infinity)).toEqual({ status: 'unconfirmed' });
    expect((await recovery.recoverSettledAssistantTurn(scope, deadline)).status).toBe('ready');
    expect(database.snapshot().retryNotBefore).toBe(new Date(deadline).toISOString());
    await expect(recovery.markAssistantRecoveryInFlight(action, receipts,'turn',database.snapshot().revision)).rejects.toMatchObject({ code: 'in_flight' });
    await expect(recovery.claimAssistantRecovery(scope, { allowStaleInFlight: true })).rejects.toMatchObject({ code: 'in_flight' });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(deadline);
    try {
      await enter(receipts);
      expect(database.snapshot().turnId).toBe(scope.turnId);
      expect(database.snapshot().retryNotBefore).toBeUndefined();
    } finally { clock.mockRestore(); }
  });

  it.each(['node', 'multi', 'unknown', 'threw', 'lost private context'])('restricts %s to evidence only; no plan or tool effects on continuation', async kind => {
    await begin(kind === 'node' ? seedRecoveryNodes(database) : { ...execution, expectedResultsAmount: kind === 'multi' ? 3 : 1 });
    if (kind === 'unknown' || kind === 'threw') database.snapshot().toolObservations = [
      { name: 'send', args: '{}', outcome: kind, observedAt: new Date().toISOString() }];
    const out = await recovery.recoverSettledAssistantTurn(scope, undefined, kind === 'lost private context');
    expect(out).toMatchObject({ status: 'ready', evidenceOnly: true, messages: receipts, continuation });
    expect(database.snapshot().settledRecovery).toBe('evidence_only');
    await expect(recovery.markAssistantRecoveryInFlight(action, undefined, 'plan')).rejects.toMatchObject({ code: 'inactive' });
    await enter(receipts);
    const effect = jest.fn(async () => 'sent');
    await expect(recovery.runAssistantRecoveryTool(scope, 'send', {}, effect)).rejects.toMatchObject({ code: 'inactive' });
    expect(effect).not.toHaveBeenCalled();
  });

  it.each(['catalog only', 'discovery', 'call', 'unknown private effect', 'evicted call', 'prior private batch'])(
    'preserves original private admission and filters %s without rebuilding private replies', async kind => {
      const privateValue = randomBytes(24).toString('hex'), account = randomUUID(), claim = randomUUID();
      const privateExecution = { ...execution, callerSource: 'interactive' as const, catalogUserSession: true as const, connectorIdHint: account };
      const call = { action: 'call', name: `connector:${account}:APP_LOOKUP`, args: { term: privateValue } };
      const messages = kind === 'prior private batch' ? [...receipts,
        { role: 'assistant', tool_calls: [{ id: 'private', function: { name: 'tools', arguments: JSON.stringify(call) } }] },
        { role: 'tool', tool_call_id: 'private', content: JSON.stringify({ success: true, result_visibility: 'ask_owner', result_connector_id: account,
          result_claim_id: claim, result: privateValue }) },
        { role: 'assistant', content: `Derived: ${privateValue}` }] : receipts;
      await begin(privateExecution, messages);
      if (kind === 'discovery') await recovery.runAssistantRecoveryTool(scope, 'tools', { action: 'search', connector_id: account, query: privateValue }, async () => ({}));
      if (kind === 'call' || kind === 'evicted call') await recovery.runAssistantRecoveryTool(scope, 'tools', call, async () => ({ result: privateValue }));
      if (kind === 'evicted call') for (let i = 0; i < 8; i++) await recovery.runAssistantRecoveryTool(scope, 'inspect', { index: i }, async () => i);
      if (kind === 'unknown private effect') await recovery.runAssistantRecoveryTool(scope, 'tools', call, async () => ({ result: privateValue }), true);
      const out = await recovery.recoverSettledAssistantTurn(scope);
      expect(out).toMatchObject({ status: 'ready', evidenceOnly: !['catalog only', 'discovery'].includes(kind) });
      expect(database.snapshot().execution).toEqual(privateExecution);
      expect(database.snapshot().messages).toEqual(kind === 'prior private batch' ? [...receipts,
        { role: 'assistant', content: expect.stringContaining('Do not replay completed connector calls') }] : receipts);
      for (const hidden of [privateValue, account, claim]) expect(JSON.stringify(out)).not.toContain(hidden);
      expect(JSON.stringify(database.writes())).not.toContain(privateValue);
      await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'in_flight' });
      await enter(database.snapshot().messages);
      await recovery.checkpointAssistantRecovery(scope, { messages: database.snapshot().messages });
      await expect(recovery.claimAssistantRecovery(scope, { allowStaleInFlight: true })).rejects.toMatchObject({ code: 'in_flight' });
    },
  );
});

describe('unconfirmed native tool receipts', () => {
  const intent = [{ role: 'user', content: 'Publish this draft' }];
  const args = { action: 'call', name: 'publish', args: { draft_id: 'draft-1' } };
  // Native router's catch resolves this envelope after dispatch. Its promise
  // does not reject, even if publication reached the external provider.
  const unknown = { success: false, name: 'publish', code: 'TOOL_OUTCOME_UNKNOWN', automatic_retry: false,
    recovery: { action: 'reconcile' } };
  async function begin() {
    await recovery.initializeAssistantRecovery(scope, execution);
    await enter(intent);
  }

  it('retains the raw outcome even when its control fields are beyond the diagnostic byte/member limits', async () => {
    await begin();
    const padding = Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`field${i}`, 'x'.repeat(200)]));
    const reply = { ...padding, ...unknown };
    const publish = jest.fn(async () => reply);
    expect(await recovery.runAssistantRecoveryTool(scope, 'tools', args, publish)).toBe(reply);
    const evidence = database.snapshot().toolObservations[0];
    expect(evidence).toMatchObject({ outcome: 'returned', reportedUnknownEffect: true });
    expect(evidence.result).not.toContain(unknown.code);
    expect(evidence.result).toContain('[truncated]');
    expect(database.snapshot()).toMatchObject({ uncertainToolEffect: true, restrictedTurnEvidence: true });
    const decision = await recovery.recoverSettledAssistantTurn(scope);
    expect(decision).toMatchObject({ status: 'ready', evidenceOnly: true, interruptionContext: expect.stringContaining('"effect":"unconfirmed"') });
    await enter(intent);
    await expect(recovery.runAssistantRecoveryTool(scope, 'tools', args, publish)).rejects.toMatchObject({ code: 'inactive' });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('propagates the restriction after 8 later returns and a subsequent completed checkpoint that omits the tool reply', async () => {
    await begin();
    await recovery.runAssistantRecoveryTool(scope, 'tools', args, async () => unknown);
    for (let i = 0; i < 8; i++) await recovery.runAssistantRecoveryTool(scope, 'inspect', {}, async () => ({ index: i }));
    expect(database.snapshot().toolObservations.every((o: any) => o.name === 'inspect')).toBe(true);
    await recovery.checkpointAssistantRecovery(scope, { messages: intent });
    expect(database.snapshot()).toMatchObject({ uncertainToolEffect: true, restrictedTurnEvidence: true, inFlight: false });
    expect(database.snapshot().toolObservations).toBeUndefined();
    await enter(intent);
    expect(await recovery.recoverSettledAssistantTurn(scope)).toMatchObject({ status: 'ready', evidenceOnly: true });
  });

  it.each([
    JSON.stringify(unknown),
    '{"success":false,"name":"publish","code":"TOOL_OUTCO…[truncated]',
    '{"detail":"prefix only…[truncated]',
    JSON.stringify({ '[truncated]': 'member or traversal limit' }),
    '[truncated: oversized text omitted]',
  ])('fails closed on a legacy returned or partial receipt: %s', async result => {
    await begin();
    database.snapshot().toolObservations = [{ name: 'tools', args: JSON.stringify(args), outcome: 'returned',
      result, observedAt: new Date().toISOString() }];
    // No marker existed before migration. A later checkpoint may drop *all*
    // observations; it must persist the marker inferred from the old revision.
    await recovery.checkpointAssistantRecovery(scope, { messages: intent });
    expect(database.snapshot().uncertainToolEffect).toBe(true);
    await enter(intent);
    expect(await recovery.recoverSettledAssistantTurn(scope)).toMatchObject({ status: 'ready', evidenceOnly: true });
  });

  it.each(['complete', 'in-flight', 'already leased'])('cannot resume write-capable tools from a %s legacy checkpoint via cron/admission', async phase => {
    await begin();
    const snapshot = database.snapshot();
    const stale = new Date(Date.now() - 30 * 60000).toISOString();
    Object.assign(snapshot, { inFlight: phase === 'in-flight', inFlightSince: stale, lastActivityAt: stale });
    delete snapshot.turnId; scope=action; // legacy writer
    if (phase === 'in-flight') {
      snapshot.toolObservations = [{ name: 'tools', args: JSON.stringify(args), outcome: 'returned',
        result: JSON.stringify(unknown), observedAt: stale }];
    } else {
      delete snapshot.toolObservations;
      snapshot.messages = [...intent, { role: 'assistant', tool_calls: [{ id: 'pub', function: { name: 'tools', arguments: JSON.stringify(args) } }] },
        { role: 'tool', tool_call_id: 'pub', content: JSON.stringify(unknown) }];
    }
    let token;
    if (phase === 'already leased') { token = snapshot.lease_token = randomUUID(); snapshot.respawnCount = 1; }
    else {
      const claim = await recovery.claimAssistantRecovery(scope, { allowStaleInFlight: true, expectedRevision: snapshot.revision });
      expect(claim.snapshot).toMatchObject({ uncertainToolEffect: true, settledRecovery: 'evidence_only' });
      token = claim.resumeToken;
    }
    const loaded = await recovery.loadAssistantRecovery(scope, token);
    expect(loaded).toMatchObject({ uncertainToolEffect: true, settledRecovery: 'evidence_only' });
    expect(database.snapshot().settledRecovery).toBe('evidence_only');
    const owner = await beginTestTurn(recovery,database,loaded.messages,{ ...scope, generation: loaded.respawnCount });
    const publish = jest.fn(async () => unknown);
    await expect(recovery.runAssistantRecoveryTool(owner, 'tools', args, publish)).rejects.toMatchObject({ code: 'inactive' });
    expect(publish).not.toHaveBeenCalled();
  });

  it('does not confuse a large successful read, discovery, preflight rejection or quoted unknown receipt with an uncertain write', async () => {
    await begin();
    await recovery.runAssistantRecoveryTool(scope, 'tools', { action: 'call', name: 'read_document' }, async () =>
      ({ success: true, result: { text: 'a'.repeat(2500), historical: unknown } }));
    await recovery.runAssistantRecoveryTool(scope, 'tools', args, async () => ({ success: false, executed: false, effectStarted: false,
      code: 'INVALID_TOOL_ARGUMENTS', automatic_retry: false, recovery: { action: 'fix_arguments' } }));
    const snapshot = database.snapshot();
    // Same successful router read from before reportedUnknownEffect existed.
    const oldRead = { ...snapshot.toolObservations[0] };
    delete oldRead.reportedUnknownEffect;
    expect(oldRead.result).toContain('[truncated]');
    snapshot.toolObservations.push(oldRead);
    snapshot.toolObservations.push({ name: 'tools', args: '{"action":"search"}', outcome: 'returned',
      result: '{"tools":[…[truncated]', observedAt: new Date().toISOString() });
    snapshot.messages.push({ role: 'user', content: JSON.stringify(unknown) }, { role: 'assistant', content: JSON.stringify(unknown) });
    expect(await recovery.recoverSettledAssistantTurn(scope)).toMatchObject({ status: 'ready', evidenceOnly: false });
    expect(database.snapshot()).not.toHaveProperty('uncertainToolEffect');
  });

  it('recognizes an old interruption’s structured unknown receipt even when its original ring is gone', async () => {
    await begin();
    database.snapshot().interruptionContext = 'RECENT TOOL OBSERVATIONS (last 8 recorded; newest last):\n' + JSON.stringify({
      name: 'tools', args: JSON.stringify(args), observedAt: new Date().toISOString(), outcome: 'returned', result: JSON.stringify(unknown),
    });
    expect(await recovery.recoverSettledAssistantTurn(scope)).toMatchObject({ status: 'ready', evidenceOnly: true });
    expect(database.snapshot().uncertainToolEffect).toBe(true);
  });
});

it('distinguishes an unavailable node binding read from a changed binding during checkpoint', async () => {
  await recovery.initializeAssistantRecovery(scope, seedRecoveryNodes(database));
  database.beforeQuery = q => { database.error = q.table === 'instance_nodes' ? { message: 'read unavailable' } : undefined; };
  await expect(recovery.checkpointAssistantRecovery(scope, { messages: receipts })).rejects.toMatchObject({ code: 'storage_unavailable' });
  expect(database.writes()).toHaveLength(1);
});

describe('trusted action lifecycle and CAS', () => {
  it.each([null, {}])('initializes missing status safely from %j', async details => {
    database.action().details = details;
    await recovery.initializeAssistantRecovery(scope, execution);
    expect(database.action().details).toEqual({ status: 'running', assistant_recovery: {
      version: 1, revision: expect.any(String), execution, messages: [], inFlight: false, respawnCount: 0,
    } });
    expect(database.writes()[0].filters).toContainEqual({ column: 'details->assistant_recovery', value: null, operator: 'is' });
    expect(database.writes()[0].filters).toContainEqual({ column: 'details->>status', value: null, operator: 'is' });
  });

  it('writes once, preserves unrelated details, and allows an identical pristine retry', async () => {
    await recovery.initializeAssistantRecovery(scope, { ...execution, systemPrompt: undefined });
    await recovery.initializeAssistantRecovery(scope, execution);
    expect(database.writes()).toHaveLength(1);
    expect(database.action().details.request_id).toBe('request-1');
    expect(database.writes()[0].filters).toEqual(expect.arrayContaining([
      { column: 'id', value: scope.userMessageLogId, operator: 'eq' },
      { column: 'instance_id', value: scope.instanceId, operator: 'eq' },
      { column: 'site_id', value: scope.siteId, operator: 'eq' },
      { column: 'user_id', value: scope.userId, operator: 'eq' },
      { column: 'log_type', value: 'user_action', operator: 'eq' },
      { column: 'trusted_user_action', value: true, operator: 'eq' },
      { column: 'details->assistant_recovery', value: null, operator: 'is' },
      { column: 'details->>status', value: 'running', operator: 'eq' },
    ]));
  });

  it('refuses to reset changed execution, progress, or in-flight effects', async () => {
    await recovery.initializeAssistantRecovery(scope, execution);
    await expect(recovery.initializeAssistantRecovery(scope, { ...execution, systemPrompt: 'different' })).rejects.toMatchObject({ code: 'conflict' });
    await enter();
    await expect(recovery.initializeAssistantRecovery(scope, execution)).rejects.toMatchObject({ code: 'conflict' });
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
    await expect(recovery.initializeAssistantRecovery(action, execution)).rejects.toMatchObject({ code: 'conflict' });
    expect(database.snapshot().messages).toEqual(receipts);
  });

  it.each(['stopped', 'cancelled', 'completed', 'failed', 'paused', 'queued', null])('blocks every operation for status %s', async status => {
    await ready();
    database.action().details.status = status;
    const operations = [
      () => recovery.initializeAssistantRecovery(scope, execution),
      () => recovery.assertAssistantRecoveryActive(scope),
      () => recovery.markAssistantRecoveryInFlight(scope),
      () => recovery.claimAssistantRecovery(scope),
      () => recovery.loadAssistantRecovery(scope, 'token'),
    ];
    for (const operation of operations) await expect(operation()).rejects.toMatchObject({ code: 'inactive' });
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: receipts })).rejects.toMatchObject({ code: 'superseded' });
    expect(database.writes()).toHaveLength(2);
  });

  it.each(['instanceId', 'siteId', 'userId', 'userMessageLogId'] as const)('does not infer a trusted scope when %s differs', async key => {
    await expect(recovery.initializeAssistantRecovery({ ...scope, [key]: 'foreign' }, execution)).rejects.toMatchObject({ code: 'missing' });
    expect(database.writes()).toHaveLength(0);
  });

  it.each([{ trusted_user_action: false }, { log_type: 'agent_action' }, { user_id: null }])('rejects nontrusted action %j', async change => {
    Object.assign(database.action(), change);
    await expect(recovery.initializeAssistantRecovery(scope, execution)).rejects.toMatchObject({ code: 'missing' });
    expect(database.writes()).toHaveLength(0);
  });

  it('rejects missing and malformed legacy state and status', async () => {
    await expect(recovery.assertAssistantRecoveryActive(scope)).rejects.toMatchObject({ code: 'missing' });
    database.action().details.assistant_recovery = { version: 1 };
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'invalid_state' });
    database.action().details = [];
    await expect(recovery.initializeAssistantRecovery(scope, execution)).rejects.toMatchObject({ code: 'invalid_state' });
    database.action().details = {};
    await expect(recovery.assertAssistantRecoveryActive(scope)).rejects.toMatchObject({ code: 'inactive' });
  });

  it('blocks fresh and previously claimed resumes for an explicitly linked interactive action', async () => {
    await recovery.initializeAssistantRecovery(scope,{...execution,callerSource:'interactive',catalogUserSession:true,executionMode:'direct'});
    await recovery.checkpointAssistantRecovery(scope,{messages:receipts});
    const explicit = `Compare /records/${randomUUID()}`;
    database.action().message = explicit;
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({code:'private_context_unavailable'});
    database.action().message = 'Unlinked user request';
    const claim = await recovery.claimAssistantRecovery(scope);
    database.action().message = explicit; // Simulate a lease issued by an earlier runtime.
    await expect(recovery.loadAssistantRecovery(scope,claim.resumeToken)).rejects.toMatchObject({code:'private_context_unavailable'});
  });

  it('ignores untrusted/new other-site actions but blocks a newer trusted action by another user', async () => {
    await ready();
    database.tables.instance_logs.push({ ...database.action(), id: 'untrusted', trusted_user_action: false, created_at: '2026-10-01T00:00:00Z' });
    database.tables.instance_logs.push({ ...database.action(), id: 'other-site', site_id: 'foreign', created_at: '2026-10-01T00:00:00Z' });
    await recovery.assertAssistantRecoveryActive(scope);
    database.tables.instance_logs.push({ ...database.action(), id: 'newer', user_id: 'another-member', created_at: '2026-10-01T00:00:00Z' });
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'inactive' });
  });

  it.each(['cancelled', 'stopped', 'paused', 'completed'])('CAS cannot overwrite concurrent %s', async status => {
    await ready();
    database.beforeUpdate = () => { database.action().details.status = status; };
    await expect(recovery.markAssistantRecoveryInFlight(scope,undefined,'turn',database.snapshot().revision)).rejects.toMatchObject({ code: 'inactive' });
    expect(database.action().details.status).toBe(status);
    expect(database.snapshot().inFlight).toBe(false);
  });

  it.each(['whatsapp_webhook', 'email_webhook'])('keeps %s turns independent through native effects and recovery', async prompt_source => {
    Object.assign(database.action().details, { gear_independent_turn: true, prompt_source });
    const gearExecution = { ...execution, agentType: 'gear', executionMode: 'direct' as const };
    await recovery.initializeAssistantRecovery(scope, gearExecution);
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
    const secondScope = { ...scope, userMessageLogId: 'second-action' };
    database.tables.instance_logs.push({ ...database.action(), id: secondScope.userMessageLogId,
      created_at: '2026-10-01T00:00:00Z', details: { status: 'running', gear_independent_turn: true, prompt_source } });
    await recovery.initializeAssistantRecovery(secondScope, gearExecution);
    await enter(receipts);
    const second = await beginTestTurn(recovery,database,[{ role: 'user', content: 'Check progress' }],secondScope);
    const purchase = jest.fn(async () => ({ success: true, id: 'purchase-once' }));
    await expect(recovery.runAssistantRecoveryTool(scope, 'purchases', { action: 'create' }, purchase))
      .resolves.toEqual({ success: true, id: 'purchase-once' });
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
    const claim = await recovery.claimAssistantRecovery(action);
    await recovery.loadAssistantRecovery(action, claim.resumeToken);
    await recovery.assertAssistantRecoveryActive({ ...action, generation: 1 });
    await recovery.assertAssistantRecoveryActive(second);
    expect(purchase).toHaveBeenCalledTimes(1);
    expect(database.tables.instance_logs[1].details.assistant_recovery).toMatchObject({ respawnCount: 0, inFlight: true });
    await expect(recovery.runAssistantRecoveryTool(scope, 'purchases', {}, purchase)).rejects.toMatchObject({ code: 'conflict' });
    expect(purchase).toHaveBeenCalledTimes(1);
  });

  it.each(['cancelled', 'stopped', 'completed', 'paused'])('independent Gear still honors %s without effects', async status => {
    Object.assign(database.action().details, { gear_independent_turn: true, prompt_source: 'whatsapp_webhook' });
    await recovery.initializeAssistantRecovery(scope, { ...execution, agentType: 'gear', executionMode: 'direct' });
    await recovery.markAssistantRecoveryInFlight(scope, receipts);
    database.action().details.status = status;
    const effect = jest.fn(async () => ({}));
    await expect(recovery.runAssistantRecoveryTool(scope, 'purchases', {}, effect)).rejects.toMatchObject({ code: 'inactive' });
    expect(effect).not.toHaveBeenCalled();
  });

  it.each([
    { gear_independent_turn: 'true' },
    { prompt_source: 'whatsapp_webhook' },
    { gear_independent_turn: false, prompt_source: 'assistant_workflow' },
  ])('does not broaden legacy or unrelated hosts from partial metadata %j', async details => {
    Object.assign(database.action().details, details);
    await ready();
    database.tables.instance_logs.push({ ...database.action(), id: 'newer', created_at: '2026-10-01T00:00:00Z' });
    await expect(recovery.assertAssistantRecoveryActive(scope)).rejects.toMatchObject({ code: 'inactive' });
  });

  it('does not let a raw Gear marker bypass newest-only ownership on another host', async () => {
    await ready();
    database.action().details.gear_independent_turn = true;
    database.tables.instance_logs.push({ ...database.action(), id: 'newer', created_at: '2026-10-01T00:00:00Z' });
    await expect(recovery.assertAssistantRecoveryActive(scope)).rejects.toMatchObject({ code: 'inactive' });
  });

  it('admits the older Gear action after delayed startup without granting other hosts independence', async () => {
    database.action().details.gear_independent_turn = true;
    database.tables.instance_logs.push({ ...database.action(), id: 'newer', created_at: '2026-10-01T00:00:00Z' });
    await expect(recovery.initializeAssistantRecovery(scope, execution)).rejects.toMatchObject({ code: 'inactive' });
    await recovery.initializeAssistantRecovery(scope, { ...execution, agentType: 'gear', executionMode: 'direct' });
    await recovery.markAssistantRecoveryInFlight(scope, receipts);
    expect(database.snapshot()).toMatchObject({ execution: { agentType: 'gear', executionMode: 'direct' }, inFlight: true });
  });

  it('does not discard a concurrent revision-aware update or retry over it', async () => {
    await ready();
    database.beforeUpdate = () => {
      database.action().details.new_field = 'retain';
      database.snapshot().revision = 'bd1c7396-5551-487d-a24d-7e447d511c14';
    };
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'conflict' });
    expect(database.action().details.new_field).toBe('retain');
    expect(database.snapshot().respawnCount).toBe(0);
    expect(database.writes()).toHaveLength(3);
  });

  it('keeps CAS filters bounded for near-limit messages and rotates the revision on every write', async () => {
    await recovery.initializeAssistantRecovery(scope, execution);
    const firstRevision = database.snapshot().revision;
    await recovery.checkpointAssistantRecovery(scope, { messages: ['x'.repeat(500 * 1024)] });
    const secondRevision = database.snapshot().revision;
    expect(secondRevision).not.toBe(firstRevision);
    await enter();
    expect(database.snapshot().revision).not.toBe(secondRevision);
    const filters = database.writes()[2].filters;
    expect(filters).toContainEqual({ column: 'details->assistant_recovery->>revision', operator: 'eq', value: secondRevision });
    expect(JSON.stringify(filters).length).toBeLessThan(1000);
  });

  it('rechecks cancellation and new actions immediately after CAS', async () => {
    await ready();
    database.afterUpdate = () => { database.action().details.status = 'cancelled'; };
    await expect(recovery.markAssistantRecoveryInFlight(scope,undefined,'turn',database.snapshot().revision)).rejects.toMatchObject({ code: 'inactive' });
    database.action().details.status = 'running';
    delete database.snapshot().turnId; // simulate a legacy in-flight action for the next race
    database.afterUpdate = () => database.tables.instance_logs.push({ ...database.action(), id: 'new', created_at: '2026-10-01' });
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: receipts })).rejects.toMatchObject({ code: 'superseded' });
  });

  it('sanitizes DB errors and thrown failures', async () => {
    database.error = { message: 'secret database URL' };
    await expect(recovery.initializeAssistantRecovery(scope, execution)).rejects.toEqual(new recovery.RecoveryError('storage_unavailable'));
    database.error = undefined;
    database.throwError = true;
    await expect(recovery.initializeAssistantRecovery(scope, execution)).rejects.toEqual(new recovery.RecoveryError('storage_unavailable'));
  });
});

describe('checkpoint, token ownership, and effect fencing', () => {
  async function readyConversation() {
    const { instanceNodeId: _node, ...conversation } = execution;
    await recovery.initializeAssistantRecovery(scope, conversation);
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts, continuation: { responseNodeIds: ['response-1'] } });
  }
  it('releases a settled no-tool turn while preserving prior receipts and continuation', async () => {
    await readyConversation();
    await enter(receipts);
    await recovery.releaseFailedAssistantTurn(scope);
    expect(database.snapshot()).toMatchObject({ inFlight: false, messages: receipts, continuation: { responseNodeIds: ['response-1'] } });
    expect((await recovery.claimAssistantRecovery(action)).snapshot.respawnCount).toBe(1);
  });
  it('rejects release based on persisted connector admission even if the live context lost it', async () => {
    await recovery.initializeAssistantRecovery(scope, { ...execution, callerSource: 'interactive', catalogUserSession: true });
    await enter(receipts);
    await expect(recovery.releaseFailedAssistantTurn(scope)).rejects.toMatchObject({ code: 'in_flight' });
    expect(database.snapshot().inFlight).toBe(true);
    const expired = new Date(Date.now() - 60 * 60_000).toISOString();
    database.snapshot().lastActivityAt = database.snapshot().inFlightSince = expired;
    await expect(recovery.claimAssistantRecovery(scope, { allowStaleInFlight: true })).rejects.toMatchObject({ code: 'in_flight' });
    // An older release writer may already have cleared inFlight.
    database.snapshot().inFlight = false;
    delete database.snapshot().turnId; scope=action;
    database.snapshot().retryNotBefore = expired;
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'in_flight' });
  });

  it('rejects an old generation that wakes after another claim was consumed', async () => {
    await readyConversation();
    const claim = await recovery.claimAssistantRecovery({ ...scope, generation: 0 });
    await recovery.loadAssistantRecovery(scope, claim.resumeToken);
    await expect(recovery.claimAssistantRecovery({ ...scope, generation: 0 })).rejects.toMatchObject({ code: 'conflict' });
    expect(database.snapshot().respawnCount).toBe(1);
  });

  it('blocks maintenance and concurrent claims until the durable provider deadline', async () => {
    await readyConversation();
    await enter(receipts);
    const deadline = Date.now() + 3600000;
    await recovery.releaseFailedAssistantTurn(scope, deadline);
    expect(database.snapshot().retryNotBefore).toBe(new Date(deadline).toISOString());
    await expect(recovery.claimAssistantRecovery(action)).rejects.toMatchObject({ code: 'in_flight' });
    expect(database.snapshot().respawnCount).toBe(0);
    database.snapshot().retryNotBefore = new Date(Date.now() - 1000).toISOString();
    expect((await recovery.claimAssistantRecovery(action)).snapshot.respawnCount).toBe(1);
  });

  it.each(['unknown', 'returned', 'threw'] as const)('never releases a failed turn after a tool %s observation', async outcome => {
    await readyConversation();
    await enter(receipts);
    database.snapshot().toolObservations = [{ name: 'publish', args: '{}', outcome, observedAt: new Date().toISOString() }];
    await expect(recovery.releaseFailedAssistantTurn(scope)).rejects.toMatchObject({ code: 'in_flight' });
    expect(database.snapshot().inFlight).toBe(true);
  });

  it('rejects missing observations, plans, fan-outs, cancellation and stale owners', async () => {
    await readyConversation();
    await enter(receipts);
    delete database.snapshot().toolObservations;
    await expect(recovery.releaseFailedAssistantTurn(scope)).rejects.toMatchObject({ code: 'in_flight' });
    database.snapshot().toolObservations = [];
    delete database.snapshot().turnId; scope=action;
    database.snapshot().inFlightKind = 'plan';
    await expect(recovery.releaseFailedAssistantTurn(scope)).rejects.toMatchObject({ code: 'in_flight' });
    database.snapshot().inFlightKind = 'turn';
    database.snapshot().execution.expectedResultsAmount = 2;
    await expect(recovery.releaseFailedAssistantTurn(scope)).rejects.toMatchObject({ code: 'in_flight' });
    database.snapshot().execution.expectedResultsAmount = 1;
    await expect(recovery.releaseFailedAssistantTurn({ ...scope, generation: 1 })).rejects.toMatchObject({ code: 'conflict' });
    database.action().details.status = 'cancelled';
    await expect(recovery.releaseFailedAssistantTurn(scope)).rejects.toMatchObject({ code: 'inactive' });
  });

  it('does not unlock node turns that can create or update response nodes outside tools', async () => {
    database.tables.instance_nodes.push({ id: 'node', instance_id: scope.instanceId, site_id: scope.siteId,
      type: 'prompt', parent_node_id: null, prompt: 'Publish', settings: {}, status: 'active' });
    await recovery.initializeAssistantRecovery(scope, { ...execution, instanceNodeId: 'node' });
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
    await enter(receipts);
    await expect(recovery.releaseFailedAssistantTurn(scope)).rejects.toMatchObject({ code: 'in_flight' });
  });
  it('never replays ambiguous in-flight work and does permit current-owner tool guards', async () => {
    await ready();
    await enter();
    await recovery.assertAssistantRecoveryActive(scope);
    await expect(recovery.markAssistantRecoveryInFlight(scope)).rejects.toMatchObject({ code: 'in_flight' });
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'in_flight' });
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
    expect(database.snapshot()).toMatchObject({ messages: receipts, continuation: { responseNodeIds: ['response-1'] }, inFlight: false });
  });

  it('claims once, consumes only the exact token once, and fences the stale generation', async () => {
    await ready();
    const claim = await recovery.claimAssistantRecovery(scope);
    expect(claim).toMatchObject({ snapshot: { messages: receipts, inFlight: false, respawnCount: 1, lease_token: claim.resumeToken } });
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'conflict' });
    await expect(recovery.assertAssistantRecoveryActive(scope)).rejects.toMatchObject({ code: 'conflict' });
    await expect(recovery.markAssistantRecoveryInFlight(scope)).rejects.toMatchObject({ code: 'conflict' });
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: [] })).rejects.toMatchObject({ code: 'superseded' });
    await expect(recovery.loadAssistantRecovery(scope, 'wrong-token')).rejects.toMatchObject({ code: 'conflict' });
    const snapshot = await recovery.loadAssistantRecovery(scope, claim.resumeToken);
    expect(snapshot.lease_token).toBeUndefined();
    expect(snapshot.messages).toEqual(receipts);
    await expect(recovery.loadAssistantRecovery(scope, claim.resumeToken)).rejects.toMatchObject({ code: 'conflict' });
    await expect(recovery.assertAssistantRecoveryActive(scope)).rejects.toMatchObject({ code: 'conflict' });
    await expect(recovery.markAssistantRecoveryInFlight(scope)).rejects.toMatchObject({ code: 'conflict' });
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: [] })).rejects.toMatchObject({ code: 'superseded' });
    const resumed = await beginTestTurn(recovery,database,undefined,{ ...scope, generation: snapshot.respawnCount });
    await recovery.checkpointAssistantRecovery(resumed, { messages: [...receipts, { role: 'assistant', content: 'Done' }] });
    expect(database.snapshot().messages).toHaveLength(4);
  });

  it('rejects an empty checkpoint and caps claims persistently at five', async () => {
    expect(MAX_RECOVERY_RESPAWNS).toBe(5);
    await recovery.initializeAssistantRecovery(scope, execution);
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'missing' });
    await recovery.checkpointAssistantRecovery(scope, { messages: receipts });
    for (let generation = 1; generation <= MAX_RECOVERY_RESPAWNS; generation++) {
      const { resumeToken } = await recovery.claimAssistantRecovery(scope);
      const loaded = await recovery.loadAssistantRecovery(scope, resumeToken);
      expect(loaded.respawnCount).toBe(generation);
    }
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'limit' });
    expect(database.snapshot().respawnCount).toBe(5);
  });

  it('allows only one simultaneous claimant', async () => {
    await ready();
    const results = await Promise.allSettled([recovery.claimAssistantRecovery(scope), recovery.claimAssistantRecovery(scope)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(database.snapshot().respawnCount).toBe(1);
  });

  it('rejects in-flight token loads even with a matching persisted token', async () => {
    await ready();
    const claim = await recovery.claimAssistantRecovery(scope);
    database.snapshot().inFlight = true;
    await expect(recovery.loadAssistantRecovery(scope, claim.resumeToken)).rejects.toMatchObject({ code: 'in_flight' });
  });

  it('never reclaims an ambiguous lease after wall-clock time passes', async () => {
    await ready();
    await recovery.claimAssistantRecovery(scope);
    database.action().created_at = '2000-01-01';
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'conflict' });
    expect(database.snapshot().respawnCount).toBe(1);
  });

  it.each([
    [{ role: 'tool', content: 'data:image/png;base64,AAAA' }],
    [{ role: 'tool', content: 'x'.repeat(MAX_RECOVERY_MESSAGES_BYTES) }],
    [{ role: 'tool', content: undefined }],
    [{ role: 'tool', content: () => 'receipt' }],
  ])('rejects unsafe messages without losing the previous receipt or in-flight fence', async message => {
    await ready();
    await enter();
    await expect(recovery.checkpointAssistantRecovery(scope, { messages: [message] })).resolves.toBe('paused');
    expect(database.action().details).toMatchObject({ status: 'paused', recovery_pause_reason: 'checkpoint_rejected' });
    expect(database.snapshot().messages).toEqual(receipts);
    expect(database.snapshot().inFlight).toBe(true);
  });

  it('saves, claims and reloads a full 2 MiB transcript without losing tool receipts', async () => {
    const messages = [...receipts, { role: 'assistant', content: '' }];
    const overhead = Buffer.byteLength(JSON.stringify(messages));
    messages[messages.length - 1].content = 'x'.repeat(MAX_RECOVERY_MESSAGES_BYTES - overhead);
    expect(Buffer.byteLength(JSON.stringify(messages))).toBe(MAX_RECOVERY_MESSAGES_BYTES);
    await recovery.initializeAssistantRecovery(scope, execution);
    await enter(receipts);
    await recovery.checkpointAssistantRecovery(scope, { messages });
    expect(database.snapshot().inFlight).toBe(false);
    const { resumeToken } = await recovery.claimAssistantRecovery(action);
    const loaded = await recovery.loadAssistantRecovery(action, resumeToken);
    expect(loaded.messages).toEqual(messages);
    expect(loaded.messages[2]).toEqual(receipts[2]);
    await recovery.assertAssistantRecoveryActive({ ...action, generation: loaded.respawnCount });
    const write = database.writes().at(-1)!;
    expect(write.filters.some(filter => filter.column === 'details')).toBe(false);
    expect(write.filters.some(filter => filter.column === 'details->assistant_recovery->>revision')).toBe(true);
  });

  it('segments closed batches in the checkpoint CAS, reconciles a lost reply and resumes from the compact window', async () => {
    const batch = (i: number) => [
      {role:'assistant',tool_calls:[{id:`list-${i}`,function:{name:'tools',arguments:'{"action":"list"}'}}]},
      {role:'tool',tool_call_id:`list-${i}`,content:JSON.stringify({success:true,tools:['x'.repeat(36000)]})},
    ];
    const input = [{role:'user',content:'Original task'}];
    const batches = Array.from({length:61}, (_,i) => batch(i)).flat();
    const previous = [...input, ...batches.slice(0, 110)];
    const messages = [...input, ...batches];
    expect(Buffer.byteLength(JSON.stringify(messages))).toBeGreaterThan(MAX_RECOVERY_MESSAGES_BYTES);
    await recovery.initializeAssistantRecovery(scope, execution);
    await enter(previous);
    const original = database.snapshot().revision;
    let archived: any[] = [];
    archive.mockImplementation(async (name, args) => {
      if (name === 'read_assistant_history_segment') return { data: { rows: archived, previous: null } };
      // Mimic the JSON wire, including PostgreSQL JSONB key reordering.
      archived = JSON.parse(JSON.stringify(args.p_rows)).map((row: any) => Object.fromEntries(Object.entries(row).reverse()));
      database.action().details = JSON.parse(JSON.stringify(args.p_details));
      throw Error('Reply lost after commit');
    });
    const ack = jest.fn();
    expect(await recovery.checkpointAssistantRecovery(scope, { messages }, ack)).toBe('saved');
    expect(archive).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledWith('commit_assistant_history_segment', expect.objectContaining({
      p_action: scope.userMessageLogId, p_site: scope.siteId, p_revision: original, p_generation: 0,
    }));
    const { history, messages: window, revision } = database.snapshot();
    expect(ack).toHaveBeenCalledWith(revision, window);
    expect(history.through).toBe(archived.length);
    expect(window[0]).toEqual(input[0]);
    expect(window.slice(-2)).toEqual(batch(60));
    expect([...archived, ...window.slice(1)]).toEqual(batches);
    expect(await recovery.readAssistantHistorySegment(action, history)).toMatchObject({ rows: archived });
    archived[1].content = 'replacement';
    await expect(recovery.readAssistantHistorySegment(action, history)).rejects.toMatchObject({ code: 'invalid_state' });
    expect(await recovery.markAssistantRecoveryInFlight(action, window, 'turn', revision)).toMatchObject({status:'begun'});
    expect(database.snapshot().history).toEqual(history);
    expect(database.snapshot().messages).toEqual(window);
  });

  it('checks every archived row for unsafe content and refuses orphaned tools', async () => {
    await ready();
    await enter(receipts);
    const messages = [...receipts, { role: 'assistant', content: 'data:image/png;base64,AAAA' },
      ...Array.from({length:10}, () => ({role: 'assistant', content: 'x'.repeat(230000)}))];
    expect(await recovery.checkpointAssistantRecovery(scope, { messages })).toBe('paused');
    expect(database.snapshot().messages).toEqual(receipts);
    expect(archive).not.toHaveBeenCalled();
  });
});

it('never persists the live private wrapper arguments or reply at either checkpoint write', async () => {
  const privateText = randomBytes(24).toString('hex');
  const args = {action:'search',query:privateText}; // mixed discovery without an explicit account filter
  const answer = {success:true, query:privateText, tools:[{name:`connector:${privateText}`,account_label:privateText}]};
  const result = {success:true, result:{returned_count:17}, receipt:{url:`/connectors/results/${privateText}`}};
  const messages = [{role:'system',content:`Selected local account: ${privateText}`}, ...receipts,
    {role:'assistant',tool_calls:[{id:'private',type:'function',function:{name:'tools',arguments:JSON.stringify(args)}}]},
    {role:'tool',tool_call_id:'private',content:JSON.stringify(answer)},
    {role:'assistant',tool_calls:[{id:'inventory',type:'function',function:{name:'tools',arguments:JSON.stringify({action:'call',name:`connector:${privateText}:SUPABASE_LIST_TABLES`})}}]},
    {role:'tool',tool_call_id:'inventory',content:JSON.stringify(result)}];
  const original = JSON.stringify(messages);
  await recovery.initializeAssistantRecovery(scope, {...execution,callerSource:'interactive',catalogUserSession:true});
  await enter(messages);
  await recovery.checkpointAssistantRecovery(scope, {messages});
  expect(JSON.stringify(database.writes())).not.toContain(privateText);
  const stored = database.snapshot().messages as any[];
  expect(stored.slice(0,3)).toEqual(receipts); // native tool evidence remains exact
  expect(JSON.parse(stored[3].tool_calls[0].function.arguments)).toEqual({action:'search',private_arguments:true});
  expect(stored[4]).toMatchObject({tool_call_id:'private',content:expect.stringContaining('not an execution receipt')});
  expect(stored[6]).toMatchObject({tool_call_id:'inventory',content:expect.stringContaining('not an execution receipt')});
  expect(JSON.stringify(database.writes())).not.toContain('returned_count');
  expect(JSON.stringify(messages)).toBe(original);
});

it('excludes the answer and all derived follow-up content from shared recovery state', async () => {
  const text = randomBytes(24).toString('hex');
  const connector = randomUUID(), claim = randomUUID();
  const messages = [{role:'user',content:'Show my numbers'},
    {role:'assistant',tool_calls:[{id:'sql',type:'function',function:{name:'tools',arguments:JSON.stringify({action:'call',name:`connector:${connector}:SUPABASE_RUN_READ_ONLY_QUERY`})}}]},
    {role:'tool',tool_call_id:'sql',content:JSON.stringify({success:true,result_visibility:'ask_owner',result_connector_id:connector,result_claim_id:claim,result:{rows:[{label:text, asset:'data:image/png;base64,AA=='}]}})},
    {role:'assistant',content:`Derived from ${text}`,reasoning_details:[{text}]}];
  const original = JSON.stringify(messages);
  await recovery.initializeAssistantRecovery(scope,{...execution,callerSource:'interactive',catalogUserSession:true});
  await enter(messages);
  await recovery.runAssistantRecoveryTool(scope,'tools',{action:'search',query:text},async () => ({result:text}),true);
  await recovery.checkpointAssistantRecovery(scope,{messages});
  expect(JSON.stringify(database.writes())).not.toContain(text);
  expect(JSON.stringify(database.writes())).not.toContain(claim);
  expect(JSON.stringify(database.writes())).not.toContain('data:image/');
  expect(database.snapshot().messages).toEqual([{role:'user',content:'Show my numbers'},
    {role:'assistant',content:expect.stringContaining('Do not replay')}]);
  expect(JSON.stringify(messages)).toBe(original);
});

it.each(['direct','routed','oversized'])('omits %s HR batches, live observations, receipts and their derived transcript from every checkpoint write', async form => {
  const [reason, roster, salary, phrase] = Array.from({ length: 4 }, () => randomBytes(20).toString('hex'));
  const items = [{ reason, roster, salary }];
  const hr = 'hr_contracts';
  const name = form === 'direct' ? hr : 'tools';
  const args = form === 'direct' ? { action: 'assign_template', items }
    : { action: 'call', name: hr, args: JSON.stringify(items), ...(form === 'oversized' && { padding: 'x'.repeat(65536) }) };
  const reply = { success: true, confirmation_message: phrase };
  const messages = [...receipts, { role: 'assistant', content: reason, reasoning_details: [{ text: salary }],
    tool_calls: [{ id: 'batch', type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', tool_call_id: 'batch', content: JSON.stringify(reply) }, { role: 'assistant', content: phrase }];
  const original = JSON.stringify(messages);
  await recovery.initializeAssistantRecovery(scope, execution);
  await enter(messages);
  expect(await recovery.runAssistantRecoveryTool(scope, name, args, async () => reply)).toBe(reply);
  await recovery.checkpointAssistantRecovery(scope, { messages });
  for (const value of [reason, roster, salary, phrase]) expect(JSON.stringify(database.writes())).not.toContain(value);
  expect(database.snapshot().messages).toEqual([...receipts, { role: 'assistant', content: expect.stringContaining('Do not replay') }]);
  expect(JSON.stringify(messages)).toBe(original);
});
