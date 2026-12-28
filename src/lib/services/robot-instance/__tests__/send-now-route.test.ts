import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { start } from 'workflow/api';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { insertUserActionLog } from '@/app/api/robots/instance/assistant/user-message-log';
import { POST } from '@/app/api/robots/instance/pending-work/send-now/route';

jest.mock('workflow/api', () => ({ start: jest.fn() }));
jest.mock('@/lib/security/assistant-instance-access', () => ({ assistantUserDatabase: jest.fn() }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn() } }));
jest.mock('@/lib/security/tool-request-principal', () => ({ canToolPrincipalAccessSite: async () => true }));
jest.mock('@/app/api/robots/instance/assistant/workflow', () => ({ runAssistantWorkflow: async () => {} }));
jest.mock('@/app/api/robots/instance/assistant/execution-routing', () => ({ admitAssistantRouting: async () => undefined }));
jest.mock('@/app/api/robots/instance/assistant/user-message-log', () => ({ insertUserActionLog: jest.fn() }));

const actor = randomUUID(), instance = randomUUID(), site = randomUUID(), pending = randomUUID(), action = randomUUID();
const base = { pending_id: pending, instance_id: instance };
const target = { ...base, user_log_id: action };
const plain = () => ({ status: 'running', prompt_source: 'assistant_route', execution_mode: 'direct', assistant_recovery: {
  version: 1, revision: randomUUID(), inFlight: false, messages: [], respawnCount: 0,
  execution: { callerSource: 'interactive', executionMode: 'direct', customTools: [], useSdkTools: false },
} });
const bearer = `Bearer ${randomBytes(32).toString('hex')}`;
function send(body: unknown, headers: Record<string, string> = { authorization: bearer }) {
  return POST(new NextRequest('https://api.example.test/api/robots/instance/pending-work/send-now', {
    method: 'POST', headers, body: JSON.stringify(body),
  }));
}

// A stateful in-memory PostgREST boundary, not a pre-scripted success per call. All
// predicates (including revision/generation and actor) must match to change a row.
function fixture() {
  const rows: Record<string, any[]> = {
    remote_instances: [{ id: instance, site_id: site, user_id: actor, is_archived: false }],
    instance_pending_work: [{ id: pending, site_id: site, instance_id: instance, user_id: actor,
      actor_verified: true, status: 'pending', activity: 'ask', message: 'Next question', system_prompt: 'answer' }],
    instance_logs: [],
  };
  const writes: { table: string; filters: Record<string, unknown>; patch: any }[] = [];
  let beforeWrite: ((table: string, patch: any) => void) | undefined;
  const state = { grant: true, location: false, loseReceiptFor: '' };
  const from = (table: string) => {
    if (!Object.hasOwn(rows, table)) throw new Error(`Unexpected table ${table}`);
    const filters: Record<string, unknown> = {};
    let patch: any, limit = Infinity;
    const result = (single = false) => {
      if (patch) beforeWrite?.(table, patch);
      const matches = rows[table].filter(row => Object.entries(filters).every(([key, value]) =>
        key.split(/->>?/).reduce((v, field) => v?.[field], row) === value)).slice(0, limit);
      if (patch && matches.length) {
        writes.push({ table, patch, filters }); matches.forEach(row => Object.assign(row, JSON.parse(JSON.stringify(patch))));
        if ((patch.status ?? patch.details?.status) === state.loseReceiptFor) return { data: null, error: { message: 'private backend error' } };
      }
      return { data: JSON.parse(JSON.stringify(single ? matches[0] ?? null : matches)), error: null };
    };
    const q: any = { select: () => q, update: (v: any) => { patch = v; return q; }, eq: (k: string, v: unknown) => { filters[k] = v; return q; },
      limit: (n: number) => { limit = n; return q; }, maybeSingle: async () => result(true), single: async () => result(true),
      then: (yes: any, no: any) => Promise.resolve(result()).then(yes, no) };
    return q;
  };
  const auth = jest.fn().mockResolvedValue({ data: { user: { id: actor, role: 'authenticated', is_anonymous: false } } });
  const db = { from: jest.fn(from), auth: { getUser: auth }, rpc: jest.fn(async (name: string, args?: unknown) => {
    if (name === 'user_can') { expect(args).toEqual({ p_site_id: site, p_command: 'update' }); return { data: state.grant }; }
    if (name === 'current_user_has_location_restrictions') return { data: state.location };
    throw new Error('Unexpected RPC');
  }) };
  jest.mocked(assistantUserDatabase).mockReturnValue(db as unknown as ReturnType<typeof assistantUserDatabase>);
  jest.mocked(supabaseAdmin.from).mockImplementation(((table: string) => {
    expect(writes.some(w => w.table === 'instance_pending_work' && w.patch.status === 'claimed')).toBe(true);
    return from(table);
  }) as typeof supabaseAdmin.from);
  const insert = jest.mocked(insertUserActionLog);
  insert.mockImplementation(async ({ actionId }) => ({ id: actionId! }));
  jest.mocked(start).mockResolvedValue({ runId: 'offline' } as never);
  const running = (changes: Record<string, unknown> = {}, details = plain()) => rows.instance_logs.push({
    id: action, instance_id: instance, site_id: site, user_id: actor, log_type: 'user_action', trusted_user_action: true,
    details, ...changes });
  return { db, auth, insert, writes, state, rows, running, beforeWrite: (fn: typeof beforeWrite) => { beforeWrite = fn; } };
}

beforeEach(() => jest.resetAllMocks());

test('requires a signed-in session, and rejects spoofed arguments before any data mutation', async () => {
  const f = fixture();
  for (const headers of [{}, { 'x-api-key': randomBytes(20).toString('hex'), authorization: bearer }]) {
    expect((await send(base, headers as Record<string,string>)).status).toBe(401);
  }
  expect(assistantUserDatabase).not.toHaveBeenCalled();
  f.auth.mockResolvedValueOnce({ data: { user: { id: actor, role: 'authenticated', is_anonymous: true } } });
  expect((await send(base)).status).toBe(401);
  for (const body of [{ ...base, user_id: actor }, { ...base, site_id: site }, { ...base, user_log_id: 'latest' }, { ...base, force: true }]) {
    expect((await send(body)).status).toBe(400);
  }
  expect(f.db.from).not.toHaveBeenCalled(); expect(supabaseAdmin.from).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled();
});

test.each(['membership', 'restricted', 'hidden parent', 'archived parent', 'foreign instance', 'foreign tenant', 'foreign actor',
  'missing', 'unverified', 'claimed', 'sent', 'foreign turn', 'busy without exact target', 'wrong target', 'ambiguous turns'])(
  '%s cannot change the queue, cancel an action, or dispatch', async kind => {
    const f = fixture(), queued = f.rows.instance_pending_work[0]; f.running();
    if (kind === 'membership') f.state.grant = false;
    if (kind === 'restricted') f.state.location = true;
    if (kind === 'hidden parent') f.rows.remote_instances = [];
    if (kind === 'archived parent') f.rows.remote_instances[0].is_archived = true;
    if (kind === 'foreign instance') queued.instance_id = randomUUID();
    if (kind === 'foreign tenant') queued.site_id = randomUUID();
    if (kind === 'foreign actor') queued.user_id = randomUUID();
    if (kind === 'missing') f.rows.instance_pending_work = [];
    if (kind === 'unverified') queued.actor_verified = false;
    if (['claimed','sent'].includes(kind)) queued.status = kind;
    if (kind === 'foreign turn') f.rows.instance_logs[0].user_id = randomUUID();
    if (kind === 'ambiguous turns') f.running({ id: randomUUID() });
    const res = await send(kind === 'busy without exact target' ? base : kind === 'wrong target' ? { ...base, user_log_id: randomUUID() } : target);
    expect([403,404,409]).toContain(res.status);
    expect(f.writes).toEqual([]); expect(supabaseAdmin.from).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled();
});

test.each(['controlled', 'plan holder', 'node', 'harness', 'in flight', 'uncertain', 'recovery', 'missing proof'])('%s is never interrupted', async kind => {
  const f = fixture(), d: any = plain(), r = d.assistant_recovery;
  if (kind === 'controlled') d.plan_control_session = true;
  if (kind === 'plan holder') r.inFlightKind = 'plan';
  if (kind === 'node') r.execution.instanceNodeId = randomUUID();
  if (kind === 'harness') r.execution.executionMode = 'harness';
  if (kind === 'in flight') r.inFlight = true;
  if (kind === 'uncertain') r.uncertainToolEffect = true;
  if (kind === 'recovery') r.respawnCount = 1;
  if (kind === 'missing proof') delete d.assistant_recovery;
  f.running({}, d);
  expect((await send(target)).status).toBe(409); expect(f.writes).toEqual([]); expect(start).not.toHaveBeenCalled();
});

test.each(['stepRetry', 'settledRecovery', 'settledTurnPending', 'restrictedTurnEvidence', 'waitingPlanId', 'resumePlanId'])(
  'an unknown or newer recovery marker (%s) is never proof that a turn can be interrupted', async key => {
    const f = fixture(), details = plain();
    const state = key === 'resumePlanId' ? details.assistant_recovery.execution : details.assistant_recovery;
    Object.assign(state, { [key]: randomUUID() });
    f.running({}, details);
    expect((await send(target)).status).toBe(409); expect(f.writes).toEqual([]); expect(start).not.toHaveBeenCalled();
  });

test.each([false, true])('dispatches stored work once; interrupts only an explicitly addressed quiescent turn (interrupt=%s)', async interrupt => {
  const f = fixture(); if (interrupt) f.running();
  const res = await send(interrupt ? target : base);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ success: true, data: { pending_id: pending, cancelled_log_id: interrupt ? action : null } });
  expect(f.writes[0]).toMatchObject({ table: 'instance_pending_work', patch: { status: 'claimed' }, filters: {
    status: 'pending', actor_verified: true, user_id: actor, instance_id: instance, site_id: site, id: pending } });
  const stopped = f.writes.filter(w => w.table === 'instance_logs');
  expect(stopped).toHaveLength(interrupt ? 1 : 0);
  if (interrupt) expect(stopped[0]).toMatchObject({ filters: { id: action, site_id: site, instance_id: instance, user_id: actor,
    trusted_user_action: true, log_type: 'user_action', 'details->>status': 'running', 'details->assistant_recovery->>revision': expect.any(String) } });
  expect(f.writes.map(w => w.table)).not.toContain('instance_plans');
  expect(jest.mocked(start).mock.calls[0][1]).toEqual(expect.arrayContaining(['Next question', expect.objectContaining({
    executionMode: 'direct', callerSource: 'background', userMessageLogId: pending })]));
  expect(f.insert).toHaveBeenCalledWith(expect.objectContaining({ actionId: pending, instanceId: instance, siteId: site, userId: actor }));
  expect((await send(base)).status).toBe(404); expect(start).toHaveBeenCalledTimes(1);
});

test.each([true,false])('owner Ask capability alone is not execution; the serialized plan check decides: %s', async allowed => {
  const f = fixture(), d = plain();
  Object.assign(d, { plan_control_session: true });
  Object.assign(d.assistant_recovery.execution, { catalogUserSession: true });
  f.running({}, d);
  (supabaseAdmin.rpc as jest.Mock).mockImplementation((name: string, args: Record<string,unknown>) => {
    if (name === 'bind_queue_run') return { abortSignal: async () => ({ data:true }) };
    expect(name).toBe('settle_queue_action');
    expect(args).toEqual({p_site:site,p_instance:instance,p_actor:actor,p_action:action,p_pending:pending,
      p_claimed:f.rows.instance_pending_work[0].claimed_at,p_status:'cancelled',p_revision:d.assistant_recovery.revision});
    if (allowed) d.status = 'cancelled';
    return { data:allowed };
  });
  const res = await send(target);
  expect(res.status).toBe(allowed ? 200 : 409);
  expect(start).toHaveBeenCalledTimes(allowed ? 1 : 0);
  expect(f.rows.instance_pending_work[0].status).toBe(allowed ? 'sent' : 'pending');
  expect(f.writes.every(w => w.table === 'instance_pending_work')).toBe(true);
});

test('losing the queue claim to a concurrent worker has zero cancellation or dispatch effects', async () => {
  const f = fixture(); f.running();
  f.beforeWrite((table, patch) => { if (table === 'instance_pending_work' && patch.status === 'claimed') f.rows[table][0].status = 'claimed'; });
  expect((await send(target)).status).toBe(404);
  expect(f.writes).toEqual([]); expect(f.rows.instance_logs[0].details.status).toBe('running'); expect(start).not.toHaveBeenCalled();
});

test('a changed recovery revision cannot be stopped by a stale read', async () => {
  const f = fixture(); f.running();
  f.beforeWrite(table => { if (table === 'instance_logs') f.rows.instance_logs[0].details.assistant_recovery.revision = randomUUID(); });
  expect((await send(target)).status).toBe(409);
  expect(f.writes.map(w => w.patch.status)).toEqual(['claimed','pending']);
  expect(f.rows.instance_logs[0].details.status).toBe('running'); expect(start).not.toHaveBeenCalled();
});

test.each(['claim','stop','insert','start','sent'])('a lost %s acknowledgement never automatically reopens or dispatches the same work twice', async phase => {
  const f = fixture(); if (phase === 'stop') f.running();
  if (phase === 'claim') f.state.loseReceiptFor = 'claimed';
  if (phase === 'stop') f.state.loseReceiptFor = 'cancelled';
  if (phase === 'insert') f.insert.mockRejectedValueOnce(new Error('private backend error'));
  if (phase === 'start') jest.mocked(start).mockRejectedValueOnce(new Error('private backend error'));
  if (phase === 'sent') f.state.loseReceiptFor = 'sent';
  const res = await send(phase === 'stop' ? target : base);
  expect(res.status).toBe(503); expect(await res.text()).not.toContain('private backend');
  expect(f.rows.instance_pending_work[0].status).not.toBe('pending');
  expect((await send(base)).status).toBe(404);
  expect(start).toHaveBeenCalledTimes(['start','sent'].includes(phase) ? 1 : 0);
});

test('an authoritative plan holder rejecting a racing insert leaves it queued with no dispatch', async () => {
  const f = fixture(); f.insert.mockRejectedValueOnce(new Error('plan_execution_busy'));
  expect((await send(base)).status).toBe(409);
  expect(f.writes.map(w => w.patch.status)).toEqual(['claimed','pending']); expect(start).not.toHaveBeenCalled();
});

test('a confirmed stop followed by a competing plan admission restores only the unstarted queue item', async () => {
  const f = fixture(); f.running();
  f.insert.mockRejectedValueOnce(new Error('plan_execution_busy'));
  expect((await send(target)).status).toBe(409);
  expect(f.rows.instance_logs[0].details.status).toBe('cancelled');
  expect(f.rows.instance_pending_work[0].status).toBe('pending');
  expect(start).not.toHaveBeenCalled();
});
