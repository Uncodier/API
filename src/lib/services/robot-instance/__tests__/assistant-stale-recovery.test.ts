import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { beginTestTurn, execution, recoveryDatabase, scope, seedRecoveryNodes } from '../test-support/assistant-recovery-fixture';
import { IN_FLIGHT_STALL_MS } from '../assistant-respawn-policy';
import { MAX_RECOVERY_RESPAWNS } from '../assistant-recovery-schema';

let database: ReturnType<typeof recoveryDatabase>;
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({
  supabaseAdmin: { from: (table: string) => database.from(table) },
}));
let recovery: typeof import('../assistant-recovery');
beforeAll(async () => { recovery = await import('../assistant-recovery'); });
const now = Date.parse('2026-10-03T02:00:00Z');
const messages = [{ role: 'user', content: 'Archive the remaining draft sequences' }];
const staleOptions = { allowStaleInFlight: true };
beforeEach(() => {
  database = recoveryDatabase();
  jest.spyOn(Date, 'now').mockReturnValue(now);
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected live request'));
});
afterEach(() => { jest.restoreAllMocks(); });

async function ready() {
  await recovery.initializeAssistantRecovery(scope, execution);
  return beginTestTurn(recovery,database,messages);
}
function expire(age = IN_FLIGHT_STALL_MS) {
  database.snapshot().inFlightSince = new Date(now - age).toISOString();
  database.snapshot().lastActivityAt = new Date(now - age).toISOString();
}
function toolLog(extra: Record<string, unknown> = {}) {
  return { id: 'tool-log', instance_id: scope.instanceId, site_id: scope.siteId, log_type: 'tool_call',
    trusted_user_action: false, created_at: new Date(now - IN_FLIGHT_STALL_MS).toISOString(),
    tool_name: 'content', tool_args: { action: 'update', content_id: 'draft-1', status: 'archived' },
    tool_result: {}, ...extra };
}

describe('expired in-flight turns resume the agent, not the tool', () => {
  it('preserves the original messages, takes one generation and includes uncertain last-tool context', async () => {
    await ready(); expire(); database.tables.instance_logs.push(toolLog());
    const claim = await recovery.claimAssistantRecovery(scope, staleOptions);
    expect(claim.snapshot).toMatchObject({ messages, inFlight: false, respawnCount: 1 });
    expect(claim.snapshot.interruptionContext).toContain('draft-1');
    expect(claim.snapshot.interruptionContext).toContain('may have succeeded even if its result is missing');
    expect(claim.snapshot.messages).toEqual(messages); // No invented tool replies.
    expect(database.writes().at(-1)?.filters).toContainEqual({ column: 'details->>status', value: 'running', operator: 'eq' });
    await expect(recovery.assertAssistantRecoveryActive(scope)).rejects.toMatchObject({ code: 'conflict' });
    await recovery.loadAssistantRecovery(scope, claim.resumeToken);
    await expect(recovery.checkpointAssistantRecovery(scope, { messages })).rejects.toMatchObject({ code: 'superseded' });
    await recovery.assertAssistantRecoveryActive({ ...scope, generation: 1 });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('still refuses in-flight work without the explicit server-side stale policy', async () => {
    await ready(); expire();
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'in_flight' });
  });

  it('does not arm a write-capable continuation when the surviving legacy log records an uncertain native publication', async () => {
    await ready(); expire();
    delete database.snapshot().toolObservations;
    database.tables.instance_logs.push(toolLog({ tool_name: 'tools', tool_args: { action: 'call', name: 'publish' },
      tool_result: { success: false, operation_outcome: 'failed', output: { success: false, name: 'publish',
        details: 'x'.repeat(2200), code: 'TOOL_OUTCOME_UNKNOWN', automatic_retry: false } } }));
    const { snapshot, resumeToken } = await recovery.claimAssistantRecovery(scope, { ...staleOptions, expectedRevision: database.snapshot().revision });
    expect(snapshot.settledRecovery).toBe('evidence_only');
    const loaded = await recovery.loadAssistantRecovery(scope, resumeToken);
    expect(loaded).toMatchObject({ settledRecovery: 'evidence_only', uncertainToolEffect: true });
    const owner = { ...scope, generation: loaded.respawnCount };
    const permit = await beginTestTurn(recovery,database,loaded.messages,owner);
    const publish = jest.fn(async () => 'sent');
    await expect(recovery.runAssistantRecoveryTool(permit, 'publish', {}, publish)).rejects.toMatchObject({ code: 'inactive' });
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([0, IN_FLIGHT_STALL_MS - 1, -60_000])('rejects fresh or future activity, age %i', async age => {
    await ready(); expire(age);
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'in_flight' });
    expect(database.snapshot().respawnCount).toBe(0);
  });

  it('rechecks latest logs even if the cron supplied an old snapshot', async () => {
    await ready(); expire();
    database.tables.instance_logs.push(toolLog({ created_at: new Date(now - 1000).toISOString() }));
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'in_flight' });
  });

  it('recovers a stalled independent Gear action without importing its active sibling receipts', async () => {
    Object.assign(database.action().details, { gear_independent_turn: true, prompt_source: 'whatsapp_webhook' });
    await recovery.initializeAssistantRecovery(scope, { ...execution, agentType: 'gear', executionMode: 'direct' });
    await recovery.markAssistantRecoveryInFlight(scope, messages); expire();
    database.snapshot().toolObservations = [{ name: 'purchases', args: '{"action":"create"}',
      outcome: 'unknown', observedAt: new Date(now - IN_FLIGHT_STALL_MS).toISOString() }];
    database.tables.instance_logs.push({ ...database.action(), id: 'newer', created_at: new Date(now).toISOString() },
      toolLog({ created_at: new Date(now).toISOString(), tool_result: { id: 'sibling-purchase' } }));
    const { snapshot } = await recovery.claimAssistantRecovery(scope, { ...staleOptions, expectedRevision: database.snapshot().revision });
    expect(snapshot.interruptionContext).toContain('purchases');
    expect(snapshot.interruptionContext).not.toContain('sibling-purchase');
    expect(snapshot.interruptionContext).not.toContain('draft-1');
    expect(snapshot.respawnCount).toBe(1);
  });

  it('does not reclaim independent Gear work with a fresh own effect observation', async () => {
    Object.assign(database.action().details, { gear_independent_turn: true, prompt_source: 'email_webhook' });
    await recovery.initializeAssistantRecovery(scope, { ...execution, agentType: 'gear', executionMode: 'direct' });
    await recovery.markAssistantRecoveryInFlight(scope, messages); expire();
    database.snapshot().toolObservations = [{ name: 'purchases', args: '{}',
      outcome: 'unknown', observedAt: new Date(now - 1000).toISOString() }];
    await expect(recovery.claimAssistantRecovery(scope, { ...staleOptions, expectedRevision: database.snapshot().revision }))
      .rejects.toMatchObject({ code: 'in_flight' });
  });

  it('requires a pinned stale revision even after the Gear worker clears inFlight', async () => {
    database.action().details.gear_independent_turn = true;
    await recovery.initializeAssistantRecovery(scope, { ...execution, agentType: 'gear', executionMode: 'direct' });
    const permit = await beginTestTurn(recovery,database,messages); expire();
    const earlier = database.snapshot().revision;
    await recovery.checkpointAssistantRecovery(permit, { messages });
    database.snapshot().lastActivityAt = new Date(now - 1000).toISOString();
    const pinned = { ...staleOptions, expectedRevision: database.snapshot().revision };
    await expect(recovery.claimAssistantRecovery(scope, { ...pinned, expectedRevision: earlier })).rejects.toMatchObject({ code: 'conflict' });
    await expect(recovery.claimAssistantRecovery(scope, pinned)).rejects.toMatchObject({ code: 'in_flight' });
    database.snapshot().lastActivityAt = new Date(now - IN_FLIGHT_STALL_MS).toISOString();
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'conflict' });
    expect(database.snapshot().respawnCount).toBe(0);
    expect((await recovery.claimAssistantRecovery(scope, pinned)).snapshot.respawnCount).toBe(1);
  });

  it('counts a recent streaming update on an old log as activity', async () => {
    await ready(); expire();
    database.tables.instance_logs.push(toolLog({ log_type: 'thinking',
      details: { last_activity_at: new Date(now - 1000).toISOString() } }));
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'in_flight' });
  });

  it('does not import another tenant or earlier action into recovery context', async () => {
    await ready(); expire();
    database.tables.instance_logs.push(toolLog({ site_id: 'other-site', message: 'foreign-tenant' }),
      toolLog({ created_at: '2020-01-01T00:00:00Z', message: 'prior-action' }), toolLog());
    const { snapshot } = await recovery.claimAssistantRecovery(scope, staleOptions);
    expect(snapshot.interruptionContext).not.toContain('foreign-tenant');
    expect(snapshot.interruptionContext).not.toContain('prior-action');
    expect(snapshot.interruptionContext).toContain('draft-1');
  });

  it('recovers a legacy first turn without timestamps/messages from the trusted original action', async () => {
    await recovery.initializeAssistantRecovery(scope, execution);
    database.snapshot().inFlight = true;
    database.tables.instance_logs.push(toolLog());
    const { snapshot } = await recovery.claimAssistantRecovery(scope, staleOptions);
    expect(snapshot.messages).toEqual([{ role: 'user', content: database.action().message }]);
    expect(snapshot.interruptionContext).toContain('draft-1');
  });

  it.each(['completed', 'cancelled', 'stopped', 'paused', 'failed'])('never resumes a %s action', async status => {
    await ready(); expire(); database.action().details.status = status;
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'inactive' });
  });

  it('rejects a superseded action and observes cancellation during CAS', async () => {
    await ready(); expire();
    database.beforeUpdate = () => { database.action().details.status = 'cancelled'; };
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'conflict' });
    database.action().details.status = 'running';
    database.tables.instance_logs.push({ ...database.action(), id: 'new-action', created_at: new Date(now).toISOString() });
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'inactive' });
  });

  it('allows exactly one simultaneous stale claimant and preserves recent progress racing the claim', async () => {
    await ready(); expire();
    const claims = await Promise.allSettled([recovery.claimAssistantRecovery(scope, staleOptions), recovery.claimAssistantRecovery(scope, staleOptions)]);
    expect(claims.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(database.snapshot().respawnCount).toBe(1);
  });

  it('rejects the stale claim when the owner writes a newer revision during evidence lookup', async () => {
    await ready(); expire();
    database.beforeUpdate = () => {
      database.snapshot().revision = 'a599c3ec-cbbe-4078-829f-3beff8bb8c7f';
      database.snapshot().lastActivityAt = new Date(now).toISOString();
    };
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'conflict' });
    expect(database.snapshot().respawnCount).toBe(0);
  });

  it('does not bypass leases, respawn caps or plan-owned execution', async () => {
    await ready(); expire(); delete database.snapshot().turnId; database.snapshot().inFlightKind = 'plan';
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'in_flight' });
    database.snapshot().inFlightKind = 'turn'; database.snapshot().respawnCount = MAX_RECOVERY_RESPAWNS;
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'limit' });
    database.snapshot().respawnCount = 0;
    database.snapshot().lease_token = 'a599c3ec-cbbe-4078-829f-3beff8bb8c7f';
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('recovers an action at the old two-restart cap without resetting its history or generation', async () => {
    await ready(); expire();
    database.snapshot().respawnCount = 2;
    database.tables.instance_logs.push(toolLog());
    const { snapshot, resumeToken } = await recovery.claimAssistantRecovery(scope, staleOptions);
    expect(snapshot.respawnCount).toBe(3);
    expect(snapshot.messages).toEqual(messages);
    expect(snapshot.interruptionContext).toContain('draft-1');
    await recovery.loadAssistantRecovery(scope, resumeToken);
    await expect(recovery.assertAssistantRecoveryActive({ ...scope, generation: 2 })).rejects.toMatchObject({ code: 'conflict' });
    await recovery.assertAssistantRecoveryActive({ ...scope, generation: 3 });
  });

  it('does not guess whether a legacy in-flight checkpoint belonged to an active plan', async () => {
    await ready(); expire(); delete database.snapshot().turnId; delete database.snapshot().inFlightKind;
    database.tables.instance_plans.push({ id: 'plan', instance_id: scope.instanceId, site_id: scope.siteId, status: 'in_progress' });
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'in_flight' });
  });

  it('claims and preserves a conversation-only restriction without touching its requirement plan', async () => {
    await ready(); expire();
    const plan = { id: 'plan', instance_id: scope.instanceId, site_id: scope.siteId,
      status: 'pending', metadata: { requirement_id: 'requirement-1' } };
    database.tables.instance_plans.push(plan);
    const claimed = await recovery.claimAssistantRecovery(scope, { ...staleOptions, conversationOnly: true });
    expect(claimed.snapshot.conversationOnly).toBe(true);
    const loaded = await recovery.loadAssistantRecovery(scope, claimed.resumeToken);
    const owner = { ...scope, generation: loaded.respawnCount };
    await expect(recovery.markAssistantRecoveryInFlight(owner, undefined, 'plan')).rejects.toMatchObject({ code: 'inactive' });
    const permit = await beginTestTurn(recovery,database,messages,owner);
    await recovery.checkpointAssistantRecovery(permit, { messages });
    const next = await recovery.claimAssistantRecovery(scope);
    expect(next.snapshot.conversationOnly).toBe(true);
    expect(database.tables.instance_plans).toEqual([plan]);
    expect(database.writes().every(query => query.table === 'instance_logs')).toBe(true);
  });

  it.each(['plan', 'legacy', 'workflow', 'foreign', 'missing'])(
    'rejects a conversation-only hint for %s work', async kind => {
      await ready(); expire();
      if (kind !== 'missing') database.tables.instance_plans.push({ id: 'plan',
        instance_id: scope.instanceId, site_id: kind === 'foreign' ? 'other-site' : scope.siteId,
        status: 'pending', metadata: { requirement_id: 'requirement-1', ...(kind === 'workflow' ? { workflow_run: true } : {}) } });
      if (kind === 'plan') database.snapshot().inFlightKind = 'plan';
      if (kind === 'legacy') delete database.snapshot().inFlightKind;
      await expect(recovery.claimAssistantRecovery(scope, { ...staleOptions, conversationOnly: true }))
        .rejects.toMatchObject({ code: 'invalid_state' });
      expect(database.snapshot().respawnCount).toBe(0);
    },
  );

  it('does not let the conversation-only option bypass fresh activity or cancellation', async () => {
    await ready(); expire(1000);
    database.tables.instance_plans.push({ id: 'plan', instance_id: scope.instanceId, site_id: scope.siteId,
      status: 'pending', metadata: { requirement_id: 'requirement-1' } });
    const options = { ...staleOptions, conversationOnly: true };
    await expect(recovery.claimAssistantRecovery(scope, options)).rejects.toMatchObject({ code: 'in_flight' });
    expire(); database.beforeUpdate = () => { database.action().details.status = 'cancelled'; };
    await expect(recovery.claimAssistantRecovery(scope, options)).rejects.toMatchObject({ code: 'conflict' });
  });

  it('retains previous uncertain evidence across checkpoints and another stale takeover', async () => {
    await ready(); expire(); database.tables.instance_logs.push(toolLog());
    const first = await recovery.claimAssistantRecovery(scope, staleOptions);
    await recovery.loadAssistantRecovery(scope, first.resumeToken);
    const resumedScope = { ...scope, generation: 1 };
    const permit = await beginTestTurn(recovery,database,messages,resumedScope);
    await recovery.checkpointAssistantRecovery(permit, { messages: [...messages, { role: 'assistant', content: 'Checking current state' }] });
    expect(database.snapshot().interruptionContext).toContain('draft-1');
    await beginTestTurn(recovery,database,database.snapshot().messages,resumedScope);
    expire(); database.tables.instance_logs = [database.action()];
    const second = await recovery.claimAssistantRecovery(scope, staleOptions);
    expect(second.snapshot.interruptionContext).toContain('draft-1');
    expect(second.snapshot.respawnCount).toBe(2);
  });

  it('keeps in-flight canvas nodes out of heuristic takeover until their output writers are fenced', async () => {
    seedRecoveryNodes(database);
    await recovery.initializeAssistantRecovery(scope, { ...execution, instanceNodeId: 'target-1' });
    await recovery.checkpointAssistantRecovery(scope, { messages, continuation: { responseNodeIds: ['same-response'] } });
    await beginTestTurn(recovery,database,messages); expire();
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'in_flight' });
  });

  it('preserves a node binding and refuses changed node content after expiry', async () => {
    seedRecoveryNodes(database);
    await recovery.initializeAssistantRecovery(scope, { ...execution, instanceNodeId: 'target-1' });
    await recovery.checkpointAssistantRecovery(scope, { messages, continuation: { responseNodeIds: ['same-response'] } });
    await beginTestTurn(recovery,database,messages); expire();
    database.tables.instance_nodes[0].prompt = { text: 'Different request' };
    await expect(recovery.claimAssistantRecovery(scope, staleOptions)).rejects.toMatchObject({ code: 'context_changed' });
  });
});

describe('per-tool recovery evidence', () => {
  it('records start before executing and returned result before the turn checkpoint', async () => {
    const turn = await ready();
    const execute = jest.fn(async () => {
      expect(database.snapshot().toolObservations.at(-1).outcome).toBe('unknown');
      return { success: true, content_id: 'draft-1', status: 'archived' };
    });
    const result = await recovery.runAssistantRecoveryTool(turn, 'content', { content_id: 'draft-1' }, execute);
    expect(result.success).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(database.snapshot().inFlight).toBe(true);
    expect(database.snapshot().messages).toEqual(messages);
    expect(database.snapshot().toolObservations[0]).toMatchObject({ name: 'content', outcome: 'returned' });
    expire();
    const { snapshot } = await recovery.claimAssistantRecovery(scope, staleOptions);
    expect(snapshot.interruptionContext).toContain('draft-1');
    expect(snapshot.interruptionContext).toContain('returned');
  });

  it('records a thrown operation as uncertain and preserves the original exception', async () => {
    const turn = await ready(); const error = new Error('Connection lost after provider accepted');
    await expect(recovery.runAssistantRecoveryTool(turn, 'send', {}, async () => { throw error; })).rejects.toBe(error);
    expect(database.snapshot().toolObservations[0].outcome).toBe('threw');
  });

  it('does not run a tool if recording its start fails', async () => {
    const turn = await ready(); const execute = jest.fn(async () => 'sent');
    database.beforeUpdate = () => { database.action().details.status = 'cancelled'; };
    await expect(recovery.runAssistantRecoveryTool(turn, 'send', {}, execute)).rejects.toMatchObject({ code: 'conflict' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps the unknown evidence when a successful effect cannot persist its returned result', async () => {
    const turn = await ready(); let effects = 0;
    await expect(recovery.runAssistantRecoveryTool(turn, 'send', {}, async () => {
      effects++;
      database.error = { message: 'Temporary database outage after provider accepted' };
      return { accepted: true };
    })).rejects.toMatchObject({ name: 'RecoveryError', code: 'storage_unavailable' });
    expect(effects).toBe(1);
    expect(database.snapshot().toolObservations[0].outcome).toBe('unknown');
    expect(database.snapshot().inFlight).toBe(true);
    expect(database.snapshot().messages).toEqual(messages);
    database.error = undefined; expire();
    const claim = await recovery.claimAssistantRecovery(scope, staleOptions);
    expect(claim.snapshot.interruptionContext).toContain('send');
    expect(claim.snapshot.interruptionContext).toContain('unknown');
  });

  it('retains an unknown result if the worker dies or loses ownership during the effect', async () => {
    const turn = await ready();
    await expect(recovery.runAssistantRecoveryTool(turn, 'send', {}, async () => {
      expire(); await recovery.claimAssistantRecovery(scope, staleOptions);
      return 'accepted';
    })).rejects.toMatchObject({ code: 'conflict' });
    expect(database.snapshot().toolObservations[0].outcome).toBe('unknown');
    expect(database.snapshot().respawnCount).toBe(1);
  });

  it('bounds observations and clears them only when a complete turn checkpoint is saved', async () => {
    const turn = await ready();
    for (let i = 0; i < 10; i++) await recovery.runAssistantRecoveryTool(turn, 'content', { index: i }, async () => i);
    expect(database.snapshot().toolObservations).toHaveLength(8);
    await recovery.checkpointAssistantRecovery(turn, { messages });
    expect(database.snapshot().toolObservations).toBeUndefined();
    expect(database.snapshot().inFlight).toBe(false);
  });
});