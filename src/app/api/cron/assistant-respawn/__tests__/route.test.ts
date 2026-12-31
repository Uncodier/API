import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as policy from '@/lib/services/robot-instance/assistant-respawn-policy';
import { canonicalRecoveryJson } from '@/lib/services/robot-instance/assistant-recovery-schema';

const from = jest.fn<(table: string) => ReturnType<typeof query>>();
const rpc = jest.fn<(...args: unknown[]) => Promise<{data: unknown; error: unknown}>>();
const countRecentRespawns = jest.fn<typeof import('@/lib/services/robot-instance/assistant-respawn').countRecentRespawns>();
const spawnSilentContinueWorkflow = jest.fn<typeof import('@/lib/services/robot-instance/assistant-respawn').spawnSilentContinueWorkflow>();
// Exercise the real policy and ownership predicate, but never import DB/workflow implementations.
const evaluateInstanceStall = jest.fn(policy.evaluateInstanceStall);
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from, rpc } }));
jest.unstable_mockModule('@/lib/status/cron-observation', () => ({
  withCronObservation: (_name: string, handler: unknown) => handler,
}));
jest.unstable_mockModule('@/lib/services/robot-instance/assistant-respawn', () => ({
  ...policy, countRecentRespawns, evaluateInstanceStall, spawnSilentContinueWorkflow,
}));

let GET: typeof import('../route').GET;
beforeAll(async () => { ({ GET } = await import('../route')); });

const MINUTE = 60 * 1000;
const NOW = Date.parse('2026-10-03T12:00:00.000Z');
const INSTANCE_ID = 'instance-1';
const STALL_LOG_TYPES = ['user_action', 'agent_action', 'thinking', 'tool_call', 'infrastructure'];
const originalSecret = process.env.CRON_SECRET;
let secret: string;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
type QueryResult = { data: unknown; error: { message: string } | null };
const ok = (data: unknown): QueryResult => ({ data, error: null });

function query(result: QueryResult, single = false) {
  return {
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(), regexMatch: jest.fn().mockReturnThis(),
    in: jest.fn().mockReturnThis(),
    gte: jest.fn().mockReturnThis(),
    lt: jest.fn().mockReturnThis(), lte: jest.fn().mockReturnThis(),
    is: jest.fn().mockReturnThis(), or: jest.fn().mockReturnThis(),
    order: jest.fn().mockReturnThis(),
    limit: single ? jest.fn().mockReturnThis() : jest.fn(async () => result),
    maybeSingle: jest.fn(async () => result),
  };
}

function enqueue(table: string, result: QueryResult, single = false) {
  const builder = query(result, single);
  from.mockImplementationOnce((actualTable) => {
    expect(actualTable).toBe(table);
    return builder;
  });
  return builder;
}

function candidates({
  recent = ok([{ instance_id: INSTANCE_ID }]), stranded = ok([]),
}: { recent?: QueryResult; stranded?: QueryResult } = {}) {
  return {
    recent: enqueue('instance_logs', recent),
    stranded: enqueue('instance_logs', stranded),
    independent: enqueue('instance_logs', ok([])),
  };
}

function activeAction({
  status = 'running', inFlight = true, lastActivityAt = ago(16 * MINUTE),
}: { status?: string; inFlight?: boolean; lastActivityAt?: string } = {}) {
  return {
    id: 'trusted-user-log', site_id: 'trusted-site', user_id: 'trusted-user',
    created_at: ago(2 * 60 * MINUTE),
    status, version: 1, revision: 'observed', in_flight: inFlight, activity: lastActivityAt,
  };
}

function toolLog(age = 16 * MINUTE) {
  return {
    id: 'log', log_type: 'tool_call', created_at: ago(age), source: null as string | null, last_activity_at: null as string | null,
  };
}

function checkpoint(action: unknown = activeAction(), logs = [toolLog()]) {
  return {
    action: enqueue('instance_logs', ok(action), true),
    logs: enqueue('instance_logs', ok(logs)),
  };
}

function request(authorization: string | null = `Bearer ${secret}`) {
  const url = new URL('https://example.invalid');
  url.pathname = '/api/cron/assistant-respawn';
  return new Request(url, { headers: authorization === null ? {} : { authorization } });
}

async function expectResult(response: Response, status: string, instanceId = INSTANCE_ID) {
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    message: 'Processed 1 active instances', results: [{ instance_id: instanceId, status }],
  });
}

function expectTrustedActionQuery(builder: ReturnType<typeof query>, instanceId = INSTANCE_ID) {
  expect(builder.eq.mock.calls).toEqual([
    ['instance_id', instanceId], ['log_type', 'user_action'], ['trusted_user_action', true],
  ]);
  // Select the latest action first, including stopped actions, rather than an older running one.
  expect(builder.order.mock.calls).toEqual([
    ['created_at', { ascending: false }], ['id', { ascending: false }],
  ]);
  expect(builder.limit).toHaveBeenCalledWith(1);
  expect(builder.maybeSingle).toHaveBeenCalledTimes(1);
}

function expectPlanQuery(builder: ReturnType<typeof query>) {
  expect(builder.select).toHaveBeenCalledWith('metadata');
  expect(builder.eq).toHaveBeenCalledWith('instance_id', INSTANCE_ID);
  expect(builder.eq).toHaveBeenCalledWith('site_id', 'trusted-site');
  expect(builder.in).toHaveBeenCalledWith('status', ['pending', 'in_progress', 'active', 'paused']);
  expect(builder.order).toHaveBeenCalledWith('updated_at', { ascending: false });
  expect(builder.limit).toHaveBeenCalledWith(1);
  expect(builder.maybeSingle).toHaveBeenCalledTimes(1);
}

beforeEach(() => {
  jest.resetAllMocks();
  secret = randomBytes(32).toString('hex');
  process.env.CRON_SECRET = secret;
  from.mockImplementation(() => { throw new Error('Unexpected database query'); });
  countRecentRespawns.mockResolvedValue(0);
  evaluateInstanceStall.mockImplementation(policy.evaluateInstanceStall);
  spawnSilentContinueWorkflow.mockResolvedValue(true);
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  try {
    expect(globalThis.fetch).not.toHaveBeenCalled();
    // Do not let the route's catch block hide an unplanned query or wrong table.
    expect(from.mock.results.filter((result) => result.type === 'throw')).toEqual([]);
  } finally {
    jest.restoreAllMocks();
    if (originalSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalSecret;
  }
});

describe('assistant respawn cron route (offline)', () => {
  it.each([
    [{ catalog: true, caller: 'interactive' }, 'paused_session_required'],
    [{ connector: 'connection', caller: 'interactive' }, 'paused_session_required'],
    [{ tries: 5 }, 'paused_recovery_limit'],
    [{ review_state:'running' }, 'paused_execution_interrupted'],
    [{ objective_state:'running' }, 'paused_execution_interrupted'],
    [{ in_flight: false, kind: null, pending: true, settled: 'context' }, 'paused_execution_interrupted'],
    [{ in_flight: false, kind: null, settled: 'context', caller: 'interactive', catalog: true }, 'paused_execution_interrupted'],
    [{ in_flight: false, kind: null, settled: 'evidence_only' }, 'paused_execution_interrupted'],
    [{ settled: 'context' }, 'paused_execution_interrupted'],
    [{ settled: 'evidence_only' }, 'paused_execution_interrupted'],
  ] as const)('settles a stale non-replayable action %j without starting another workflow', async (fields, result) => {
    candidates(); checkpoint({ ...activeAction(), kind: 'turn', revision: 'observed', ...fields });
    enqueue('instance_plans', ok(null), true);
    countRecentRespawns.mockResolvedValue(5);
    rpc.mockResolvedValue({data: result, error: null});
    await expectResult(await GET(request()), result);
    expect(rpc).toHaveBeenCalledWith('pause_stalled_assistant_turn', { p_action: 'trusted-user-log', p_instance: INSTANCE_ID,
      p_site: 'trusted-site', p_user: 'trusted-user', p_revision: 'observed' });
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });
  it.each([
    ['native permit', { in_flight: true, caller: 'interactive', catalog: true }, ago(-60 * MINUTE)],
    ['contextual timer', { in_flight: false, pending: true, settled: 'context' }, ago(-60 * MINUTE)],
    ['recently due contextual timer', { in_flight: false, pending: true, settled: 'evidence_only' }, ago(14 * MINUTE)],
  ] as const)('leaves a %s with its existing workflow', async (_kind, fields, deadline) => {
    candidates(); checkpoint({ ...activeAction(), kind: 'turn', ...fields, deadline }, [{ ...toolLog(), log_type: 'user_action' }]);
    await expectResult(await GET(request()), 'healthy_or_fresh');
    expect(rpc).not.toHaveBeenCalled(); expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });
  it.each([14, 16])('retains the post-wake grace when a private turn dies %i minutes after consuming its long-delay permit', async minutes => {
    // The action and the only log are older than both scan windows. The consumed
    // permit has no deadline: lastActivityAt is the remaining discovery signal.
    const old = ago(25 * 60 * MINUTE);
    const scan = candidates({ recent: ok([]), stranded: ok([{ instance_id: INSTANCE_ID }]) });
    checkpoint({ ...activeAction({ lastActivityAt: ago(minutes * MINUTE) }), created_at: old,
      kind: 'turn', caller: 'interactive', catalog: true, deadline: null }, [{ ...toolLog(), created_at: old, log_type: 'user_action' }]);
    if (minutes >= 15) {
      enqueue('instance_plans', ok(null), true);
      rpc.mockResolvedValue({ data: 'paused_session_required', error: null });
    }
    await expectResult(await GET(request()), minutes < 15 ? 'healthy_or_fresh' : 'paused_session_required');
    expect(scan.stranded.or).toHaveBeenCalledWith(expect.stringContaining(`details->assistant_recovery->>lastActivityAt.gte.${ago(24 * 60 * MINUTE)}`));
    expect(rpc).toHaveBeenCalledTimes(minutes < 15 ? 0 : 1);
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });
  it('does not use a new workflow as a fallback if the stale pause cannot be confirmed', async () => {
    candidates(); checkpoint({ ...activeAction({ inFlight:false }), pending: true, settled: 'context' });
    enqueue('instance_plans', ok(null), true); rpc.mockResolvedValue({data:null, error: {}});
    await expectResult(await GET(request()), 'recovery_check_failed');
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });
  it.each([{node_id:'bound-node', in_flight:true, kind:'plan'}, {kind:'plan'}])('leaves a non-conversational settled turn %j with its owner', async fields => {
    candidates(); enqueue('instance_logs', ok({ ...activeAction(), settled:'evidence_only', ...fields }), true);
    await expectResult(await GET(request()), 'skipped_unsafe_checkpoint');
    expect(rpc).not.toHaveBeenCalled(); expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });
  const nodeId = randomUUID();
  const graph = { target: { id: nodeId, type: 'publish', parent: null, prompt: { text: 'Publish' }, settings: {} }, linked: [] };
  const nodeFingerprint = createHash('sha256').update(canonicalRecoveryJson(graph)).digest('hex');
  const graphVersion = createHash('sha256').update('node row versions').digest('hex');
  const nodeAction = { ...activeAction(), node_id: nodeId, tries: 2, fingerprint: nodeFingerprint, kind: 'turn' };
  it.each([
    ['initial step crash before a response identity', { tries: 0 }],
    ['evidence handoff before begin', { in_flight: false, kind: null, settled: 'evidence_only', pending: true }],
    ['in-flight evidence report', { settled: 'evidence_only' }],
    ['stranded after evidence checkpoint', { in_flight: false, kind: null, settled: 'evidence_only' }],
  ] as const)('pauses the original scoped node action only: %s', async (_name, state) => {
    candidates({ recent: ok([]), stranded: ok([{ instance_id: INSTANCE_ID }]) });
    const action = { ...nodeAction, ...state };
    checkpoint(action); enqueue('instance_plans', ok(null), true);
    countRecentRespawns.mockResolvedValue(5); // The cap is irrelevant to a pause.
    rpc.mockResolvedValueOnce({ data: {graph, version:graphVersion}, error: null }).mockResolvedValueOnce({ data: 'paused_execution_interrupted', error: null });
    await expectResult(await GET(request()), 'paused_execution_interrupted');
    expect(rpc.mock.calls).toEqual([
      ['inspect_stalled_assistant_node', { p_action: action.id, p_instance: INSTANCE_ID, p_user: action.user_id,
        p_site: action.site_id, p_revision: action.revision, p_node: nodeId, p_generation: action.tries }],
      ['pause_stalled_assistant_turn', { p_instance: INSTANCE_ID, p_site: action.site_id, p_action: action.id,
        p_user: action.user_id, p_revision: action.revision, p_node: nodeId, p_generation: action.tries,
        p_fingerprint: nodeFingerprint, p_graph_version: graphVersion }],
    ]);
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });
  it.each(['missing generation','bad fingerprint','missing graph','edited inputs','changed during read','missing migration'])
  ('never falls back to an unfenced pause or a new node writer: %s', async failure => {
    candidates(); checkpoint({ ...nodeAction, ...(failure === 'bad fingerprint' && { fingerprint: 'invalid' }),
      ...(failure === 'missing generation' && { tries: null }) }); enqueue('instance_plans', ok(null), true);
    rpc.mockResolvedValueOnce({ data: failure === 'missing graph' ? null : { version: graphVersion,
      graph: failure === 'edited inputs' ? { ...graph, target: { ...graph.target, prompt: 'changed' } } : graph }, error: null })
      .mockResolvedValueOnce(failure === 'missing migration' ? { data: null, error: {} } : { data: 'skipped_changed_checkpoint', error: null });
    const invalid = failure === 'bad fingerprint' || failure === 'missing generation';
    await expectResult(await GET(request()), invalid ? 'skipped_unsafe_checkpoint'
      : failure === 'missing migration' ? 'recovery_check_failed' : 'skipped_changed_checkpoint');
    expect(rpc).toHaveBeenCalledTimes(invalid ? 0 : failure === 'missing graph' || failure === 'edited inputs' ? 1 : 2);
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });
  it.each([{ activity: ago(14 * MINUTE) }, { deadline: ago(-60 * MINUTE) }, { deadline: ago(14 * MINUTE) }])(
    'leaves fresh or scheduled node handoffs alone: %j', async activity => {
      candidates(); checkpoint({ ...nodeAction, ...activity, in_flight: false, kind: null, pending: true, settled: 'evidence_only' });
      await expectResult(await GET(request()), 'healthy_or_fresh');
      expect(rpc).not.toHaveBeenCalled();
      expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
    });
  it('retains existing bound recovery for an ordinary completed node checkpoint', async () => {
    candidates(); checkpoint({ ...nodeAction, in_flight: false, kind: null }); enqueue('instance_plans', ok(null), true);
    await expectResult(await GET(request()), 'respawned');
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledWith(expect.objectContaining({ userMessageLogId: nodeAction.id }),
      { allowStaleInFlight: true, expectedRevision: nodeAction.revision });
    expect(rpc).not.toHaveBeenCalled();
  });
  it('retains ordinary recovery for a stale public completed contextual checkpoint', async () => {
    candidates(); checkpoint({ ...activeAction({inFlight:false}), settled:'context' });
    enqueue('instance_plans', ok(null), true);
    await expectResult(await GET(request()), 'respawned');
    expect(rpc).not.toHaveBeenCalled(); expect(spawnSilentContinueWorkflow).toHaveBeenCalledTimes(1);
  });
  it.each([undefined, '', ' \t '])('requires a configured nonblank secret: %j', async (configured) => {
    if (configured === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = configured;
    // This also catches accidental acceptance of an interpolated missing env value.
    const response = await GET(request(`Bearer ${process.env.CRON_SECRET?.trim()}`));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(from).not.toHaveBeenCalled();
    expect(countRecentRespawns).not.toHaveBeenCalled();
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it.each(['missing', 'mismatched'])('rejects %s authorization before database access', async (kind) => {
    const authorization = kind === 'missing' ? null : `Bearer ${randomBytes(32).toString('hex')}`;
    const response = await GET(request(authorization));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(from).not.toHaveBeenCalled();
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it('accepts the runtime-generated secret with surrounding environment whitespace', async () => {
    process.env.CRON_SECRET = ` \t${secret}\n `;
    candidates({ recent: ok([]) });
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: 'Processed 0 active instances', results: [] });
    expect(from).toHaveBeenCalledTimes(3);
    expect(countRecentRespawns).not.toHaveBeenCalled();
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it('merges and deduplicates recent logs with trusted running in-flight candidates from 24 hours', async () => {
    const queries = candidates({
      recent: ok([{ instance_id: INSTANCE_ID }, { instance_id: INSTANCE_ID }, { instance_id: null }]),
      stranded: ok([{ instance_id: INSTANCE_ID }, { instance_id: 'stranded-instance' }, { instance_id: '' }]),
    });
    checkpoint();
    enqueue('instance_plans', ok(null), true);
    const stranded = checkpoint(activeAction({ lastActivityAt: ago(2 * 60 * MINUTE) }), [toolLog(2 * 60 * MINUTE)]);
    enqueue('instance_plans', ok(null), true);

    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: 'Processed 2 active instances',
      results: [
        { instance_id: INSTANCE_ID, status: 'respawned' },
        { instance_id: 'stranded-instance', status: 'respawned' },
      ],
    });
    expect(queries.recent.select).toHaveBeenCalledWith('instance_id');
    expect(queries.recent.in).toHaveBeenCalledWith('log_type', STALL_LOG_TYPES);
    expect(queries.recent.gte).toHaveBeenCalledWith('created_at', ago(30 * MINUTE));
    expect(queries.recent.order).toHaveBeenCalledWith('created_at', { ascending: false });
    expect(queries.recent.limit).toHaveBeenCalledWith(2000);
    expect(queries.stranded.select).toHaveBeenCalledWith('instance_id');
    expect(queries.stranded.eq.mock.calls).toEqual([
      ['log_type', 'user_action'], ['trusted_user_action', true],
      ['details->>status', 'running'],
    ]);
    expect(queries.stranded.or.mock.calls).toEqual([
      [`details->assistant_recovery->>retryNotBefore.is.null,details->assistant_recovery->>retryNotBefore.lte.${ago(15 * MINUTE)}`],
      ['details->assistant_recovery->>inFlight.eq.true,details->assistant_recovery->>settledRecovery.in.(context,evidence_only),details->assistant_recovery->>askDelivery.not.is.null'],
      [`created_at.gte.${ago(24 * 60 * MINUTE)},details->assistant_recovery->>retryNotBefore.gte.${ago(24 * 60 * MINUTE)},details->assistant_recovery->>lastActivityAt.gte.${ago(24 * 60 * MINUTE)}`],
    ]);
    expect(queries.stranded.is).toHaveBeenCalledWith('details->assistant_recovery->>lease_token', null);
    expect(queries.stranded.order).toHaveBeenCalledWith('created_at', { ascending: false });
    expect(queries.stranded.limit).toHaveBeenCalledWith(200);
    expect(stranded.logs.eq).toHaveBeenCalledWith('instance_id', 'stranded-instance');
    expect(stranded.logs.in).toHaveBeenCalledWith('log_type', STALL_LOG_TYPES);
    expect(stranded.logs.limit).toHaveBeenCalledWith(10);
    expect(stranded.logs.gte).not.toHaveBeenCalled();
    expectTrustedActionQuery(stranded.action, 'stranded-instance');
    expect(countRecentRespawns.mock.calls).toEqual([[INSTANCE_ID], ['stranded-instance']]);
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledTimes(2);
    expect(spawnSilentContinueWorkflow).toHaveBeenNthCalledWith(2, {
      instanceId: 'stranded-instance', siteId: 'trusted-site', userId: 'trusted-user', userMessageLogId: 'trusted-user-log',
    }, { allowStaleInFlight: true, expectedRevision: 'observed' });
    expect(from).toHaveBeenCalledTimes(9);
  });

  it.each([
    ['independent Gear', { gear_marker: true, agent_type: 'gear', mode: 'direct' }],
    ['Desktop', { workspace_provider: 'desktop' }],
  ] as const)('skips a latest %s action before reading any instance tail', async (_kind, markers) => {
    candidates();
    const latest = enqueue('instance_logs', ok({ ...activeAction(), ...markers }), true);
    const response = await GET(request());
    expect(await response.json()).toMatchObject({ results: [] });
    const fields = String(latest.select.mock.calls[0][0]).replace(/\s/g, '').split(',');
    expect(fields.sort()).toEqual([
      'id', 'site_id', 'user_id', 'status:details->>status', 'gear_marker:details->gear_independent_turn',
      'workspace_provider:details->>workspace_provider',
      'version:details->assistant_recovery->version', 'in_flight:details->assistant_recovery->inFlight',
      'activity:details->assistant_recovery->>lastActivityAt', 'kind:details->assistant_recovery->>inFlightKind',
      'revision:details->assistant_recovery->>revision', 'tries:details->assistant_recovery->respawnCount',
      'review_state:details->assistant_recovery->review->>status', 'objective_state:details->assistant_recovery->objective->>status',
      'delivery:details->assistant_recovery->>askDelivery', 'review_pending:details->assistant_recovery->askReviewPending',
      'fingerprint:details->assistant_recovery->>nodeFingerprint',
      'settled:details->assistant_recovery->>settledRecovery', 'pending:details->assistant_recovery->settledTurnPending',
      'deadline:details->assistant_recovery->>retryNotBefore',
      'catalog:details->assistant_recovery->execution->catalogUserSession', 'connector:details->assistant_recovery->execution->>connectorIdHint',
      'caller:details->assistant_recovery->execution->>callerSource',
      'conversation_only:details->assistant_recovery->conversationOnly', 'node_id:details->assistant_recovery->execution->>instanceNodeId',
      'agent_type:details->assistant_recovery->execution->>agentType', 'mode:details->assistant_recovery->execution->>executionMode',
    ].sort());
    expect(from).toHaveBeenCalledTimes(4);
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it.each([true, false])('preserves generic agent reply presence (%s) without reading message or details', async (nonblank) => {
    candidates();
    const { logs } = checkpoint(activeAction({ inFlight: false }), [{ ...toolLog(), log_type: 'agent_action' }]);
    const probe = enqueue('instance_logs', ok(nonblank ? { id: 'log' } : null), true);
    if (!nonblank) enqueue('instance_plans', ok(null), true);
    await expectResult(await GET(request()), nonblank ? 'healthy_or_fresh' : 'respawned');
    expect(logs.select).toHaveBeenCalledWith('id,log_type,created_at,source:details->>source,last_activity_at:details->>last_activity_at');
    expect(probe.select).toHaveBeenCalledWith('id');
    expect(probe.eq).toHaveBeenCalledWith('id', 'log');
    expect(probe.regexMatch).toHaveBeenCalledWith('message', expect.any(String));
  });

  it('still recovers a stranded turn beyond LOOKBACK even when the recent-log query is empty', async () => {
    candidates({ recent: ok([]), stranded: ok([{ instance_id: INSTANCE_ID }]) });
    checkpoint(activeAction({ lastActivityAt: ago(2 * 60 * MINUTE) }), [toolLog(2 * 60 * MINUTE)]);
    enqueue('instance_plans', ok(null), true);

    await expectResult(await GET(request()), 'respawned');
    expect(evaluateInstanceStall.mock.results[0].value).toBe('respawn');
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledTimes(1);
  });

  it.each([2, 4, 5])('applies the five-respawn ceiling after %i recent recoveries', async (count) => {
    candidates();
    checkpoint();
    countRecentRespawns.mockResolvedValue(count);
    if (count < 5) enqueue('instance_plans', ok(null), true);
    await expectResult(await GET(request()), count < 5 ? 'respawned' : 'max_respawns_reached');
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledTimes(count < 5 ? 1 : 0);
  });

  it.each([15, 16])('allows stale in-flight recovery at %i minutes with the trusted action scope', async (minutes) => {
    candidates();
    const action = activeAction({ lastActivityAt: ago(minutes * MINUTE) });
    const logs = [toolLog(minutes * MINUTE)];
    const queries = checkpoint(action, logs);
    const plan = enqueue('instance_plans', ok(null), true);

    await expectResult(await GET(request()), 'respawned');
    expectTrustedActionQuery(queries.action);
    expectPlanQuery(plan);
    expect(countRecentRespawns).toHaveBeenCalledWith(INSTANCE_ID);
    expect(evaluateInstanceStall).toHaveBeenCalledWith({
      logs: logs.map(({ log_type, created_at, source, last_activity_at }) => ({ log_type, created_at, details: { source: source ?? undefined, last_activity_at: last_activity_at ?? undefined } })), nowMs: NOW, recentRespawnCount: 0, inFlight: true,
      lastActivityAt: action.activity,
    });
    expect(evaluateInstanceStall.mock.results[0].value).toBe('respawn');
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledTimes(1);
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledWith({
      instanceId: INSTANCE_ID, siteId: action.site_id, userId: action.user_id, userMessageLogId: action.id,
    }, { allowStaleInFlight: true, expectedRevision: 'observed' });
  });

  it.each([
    { name: 'checkpoint heartbeat', logAge: 20 * MINUTE, activityAge: 15 * MINUTE - 1 },
    { name: 'latest tool log', logAge: 15 * MINUTE - 1, activityAge: 20 * MINUTE },
    { name: 'in-flight turn older than the ordinary three-minute threshold', logAge: 14 * MINUTE, activityAge: 14 * MINUTE },
  ])('does not spawn when the $name is fresh under the real in-flight policy', async ({ logAge, activityAge }) => {
    candidates();
    checkpoint(activeAction({ lastActivityAt: ago(activityAge) }), [toolLog(logAge)]);

    await expectResult(await GET(request()), 'healthy_or_fresh');
    expect(evaluateInstanceStall).toHaveBeenCalledTimes(1);
    expect(evaluateInstanceStall.mock.results[0].value).toBe('healthy_or_fresh');
    expect(from).toHaveBeenCalledTimes(5); // No plan lookup or workflow admission.
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it('does not spawn for a 16-minute-old log with a fresh streaming heartbeat', async () => {
    candidates();
    const action = activeAction({ lastActivityAt: ago(16 * MINUTE) });
    const logs = [{ ...toolLog(16 * MINUTE), last_activity_at: ago(MINUTE) }];
    checkpoint(action, logs);

    await expectResult(await GET(request()), 'healthy_or_fresh');
    expect(evaluateInstanceStall).toHaveBeenCalledTimes(1);
    expect(evaluateInstanceStall).toHaveBeenCalledWith({
      logs: logs.map(({ log_type, created_at, source, last_activity_at }) => ({ log_type, created_at, details: { source: source ?? undefined, last_activity_at: last_activity_at ?? undefined } })), nowMs: NOW, recentRespawnCount: 0, inFlight: true,
      lastActivityAt: action.activity,
    });
    expect(evaluateInstanceStall.mock.results[0].value).toBe('healthy_or_fresh');
    expect(from).toHaveBeenCalledTimes(5); // The heartbeat prevents even a plan lookup.
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it.each(['completed', 'cancelled', 'stopped', 'failed', 'paused'])('skips the latest %s action despite a stale tool tail', async (status) => {
    candidates({ stranded: ok([{ instance_id: INSTANCE_ID }]) });
    const queries = checkpoint(activeAction({ status }));

    await expectResult(await GET(request()), 'skipped_no_active_checkpoint');
    expectTrustedActionQuery(queries.action);
    expect(countRecentRespawns).not.toHaveBeenCalled();
    expect(evaluateInstanceStall).not.toHaveBeenCalled();
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
    expect(from).toHaveBeenCalledTimes(4);
  });

  it.each([
    { name: 'workflow runner', metadata: { workflow_run: true } },
    { name: 'workflow template', metadata: { workflow_template: true } },
    { name: 'requirement', metadata: { requirement_id: 'requirement-1' } },
  ])('does not take over a plan managed by a $name', async ({ metadata }) => {
    candidates();
    checkpoint();
    const plan = enqueue('instance_plans', ok({ metadata }), true);

    await expectResult(await GET(request()), 'skipped_workflow_managed');
    expectPlanQuery(plan);
    expect(evaluateInstanceStall.mock.results[0].value).toBe('respawn');
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it('resumes a known conversational turn alongside a requirement plan in conversation-only mode', async () => {
    candidates();
    const action = activeAction();
    Object.assign(action, { kind: 'turn' });
    checkpoint(action);
    enqueue('instance_plans', ok({ metadata: { requirement_id: 'requirement-1' } }), true);
    await expectResult(await GET(request()), 'respawned');
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledWith({
      instanceId: INSTANCE_ID, siteId: 'trusted-site', userId: 'trusted-user', userMessageLogId: 'trusted-user-log',
    }, { allowStaleInFlight: true, expectedRevision: 'observed', conversationOnly: true });
  });

  it('retains conversation-only recovery after the first resumed turn saved its checkpoint', async () => {
    candidates(); const action = activeAction({ inFlight: false });
    Object.assign(action, { conversation_only: true });
    checkpoint(action);
    enqueue('instance_plans', ok({ metadata: { requirement_id: 'requirement-1' } }), true);
    await expectResult(await GET(request()), 'respawned');
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledWith(expect.any(Object), {
      allowStaleInFlight: true, expectedRevision: 'observed', conversationOnly: true,
    });
  });

  it.each([
    { snapshot: { kind: 'plan' }, metadata: { requirement_id: 'requirement-1' } },
    { snapshot: { kind: 'turn', node_id: 'node' }, metadata: { requirement_id: 'requirement-1' } },
    { snapshot: { kind: 'turn' }, metadata: { workflow_run: true, requirement_id: 'requirement-1' } },
    { snapshot: { kind: 'turn' }, metadata: { workflow_template: true } },
  ])('does not misclassify managed execution as conversation: %j', async ({ snapshot, metadata }) => {
    candidates(); const action = activeAction();
    Object.assign(action, snapshot);
    checkpoint(action); enqueue('instance_plans', ok({ metadata }), true);
    await expectResult(await GET(request()), 'skipped_workflow_managed');
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it('skips recovery when plan ownership cannot be read', async () => {
    candidates();
    checkpoint();
    const plan = enqueue('instance_plans', { data: null, error: { message: 'Plan lookup unavailable' } }, true);

    await expectResult(await GET(request()), 'skipped_plan_lookup_error');
    expectPlanQuery(plan);
    expect(evaluateInstanceStall.mock.results[0].value).toBe('respawn');
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it.each(['recent', 'stranded'] as const)('fails closed when the %s candidate query fails, even with candidates returned', async (source) => {
    const error = { message: `${source} candidate lookup unavailable` };
    candidates({
      recent: ok([{ instance_id: INSTANCE_ID }]),
      stranded: ok([{ instance_id: 'stranded-instance' }]),
      [source]: { data: [{ instance_id: INSTANCE_ID }], error },
    });

    const response = await GET(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: error.message });
    expect(from).toHaveBeenCalledTimes(3);
    expect(countRecentRespawns).not.toHaveBeenCalled();
    expect(evaluateInstanceStall).not.toHaveBeenCalled();
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it('skips recovery when the latest trusted action lookup fails', async () => {
    candidates();
    enqueue('instance_logs', { data: activeAction(), error: { message: 'Action lookup unavailable' } }, true);

    await expectResult(await GET(request()), 'skipped_no_active_checkpoint');
    expect(countRecentRespawns).not.toHaveBeenCalled();
    expect(evaluateInstanceStall).not.toHaveBeenCalled();
    expect(spawnSilentContinueWorkflow).not.toHaveBeenCalled();
  });

  it('reports a false/ambiguous claim as unsafe without retrying or claiming success', async () => {
    candidates();
    checkpoint();
    enqueue('instance_plans', ok(null), true);
    spawnSilentContinueWorkflow.mockResolvedValue(false);

    await expectResult(await GET(request()), 'skipped_unsafe_checkpoint');
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledTimes(1);
    expect(spawnSilentContinueWorkflow).toHaveBeenCalledWith({
      instanceId: INSTANCE_ID, siteId: 'trusted-site', userId: 'trusted-user', userMessageLogId: 'trusted-user-log',
    }, { allowStaleInFlight: true, expectedRevision: 'observed' });
    expect(countRecentRespawns).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledTimes(6);
  });
});
