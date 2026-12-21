import { randomBytes, randomUUID } from 'node:crypto';
import { createRedactor } from '@/lib/harness/security';
const upsert = jest.fn();
const maybeSingle = jest.fn();
const query = { eq: jest.fn().mockReturnThis(), maybeSingle };
const from = jest.fn((..._args: any[]) => ({ upsert, select: () => query }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: (...args: any[]) => from(...args) } }));
import { readLegacyFinishGeneration, writeRequirementInstanceLog } from '../requirement-instance-log';

beforeEach(() => { jest.clearAllMocks(); upsert.mockResolvedValue({ error: null }); });
const run = () => ({ siteId: randomUUID(), userId: randomUUID(), instanceId: randomUUID(), requirementId: randomUUID(),
  sessionId: randomUUID(), runId: randomUUID(), executionGeneration: 3 });

test('writes idempotent instance-scoped audit with trusted host provenance, never a user action', async () => {
  const scope = run();
  const event = { key: 'tool-result:one', log_type: 'tool_result', message: 'Tool finished.',
    details: { session_id: 'forged', run_id: 'forged' } };
  await writeRequirementInstanceLog(scope, event);
  await writeRequirementInstanceLog({ ...scope, runId: randomUUID() }, event);
  expect(from).toHaveBeenCalledWith('instance_logs');
  expect(upsert.mock.calls[0][0]).toMatchObject({ instance_id: scope.instanceId, site_id: scope.siteId,
    trusted_user_action: false, details: { session_id: scope.sessionId, run_id: scope.runId } });
  expect(upsert.mock.calls[1][0].id).toBe(upsert.mock.calls[0][0].id);
  expect(upsert.mock.calls[0][1]).toEqual({ onConflict: 'id', ignoreDuplicates: true });
});

test('legacy lookup uses the original deterministic event ID and rejects missing or unrelated provenance', async () => {
  const scope = { ...run(), executionGeneration: 0 };
  const event = { key: 'tool-result:finish', log_type: 'tool_result', message: 'Result', tool_name: 'finish_task', tool_call_id: 'finish' };
  await writeRequirementInstanceLog(scope, event);
  const { id, details } = upsert.mock.calls[0][0];
  const reopened = { ...scope, executionGeneration: 6, runId: randomUUID() };
  const lookup = () => readLegacyFinishGeneration(reopened, event.key, event.tool_call_id);
  maybeSingle.mockResolvedValueOnce({ data: { details } });
  expect(await lookup()).toBe(0);
  expect(query.eq.mock.calls).toEqual(expect.arrayContaining([['id', id], ['site_id', scope.siteId], ['instance_id', scope.instanceId],
    ['user_id', scope.userId], ['tool_call_id', 'finish'], ['tool_name', 'finish_task'], ['log_type', 'tool_result'],
    ['trusted_user_action', false], ['is_error', false]]));
  for (const patch of [{ session_id: randomUUID() }, { requirement_id: randomUUID() }, { event_key: 'other' },
    { execution_mode: 'conversation' }, { execution_generation: '0' }, { execution_generation: -1 }]) {
    maybeSingle.mockResolvedValueOnce({ data: { details: { ...details, ...patch } } });
    await expect(lookup()).rejects.toThrow('provenance unavailable');
  }
  maybeSingle.mockResolvedValueOnce({ data: null });
  await expect(lookup()).rejects.toThrow('provenance unavailable');
});

test('redacts sensitive text and nested receipts before writing', async () => {
  const secret = randomBytes(32).toString('hex');
  const url = new URL('https://example.test/private');
  url.username = 'test'; url.password = secret;
  await writeRequirementInstanceLog(run(), { key: 'redaction', log_type: 'error',
    message: secret, tool_args: { url: url.toString() }, tool_result: { nested: [secret] } }, createRedactor([secret]));
  expect(JSON.stringify(upsert.mock.calls)).not.toContain(secret);
});

test('failed write is fatal, without provider/effect retries or raw database errors', async () => {
  upsert.mockResolvedValue({ error: { message: 'private database payload' } });
  await expect(writeRequirementInstanceLog(run(), { key: 'failure', log_type: 'error', message: 'Stopped' }))
    .rejects.toMatchObject({ name: 'RecoveryError', message: 'Instance execution audit persistence unavailable' });
  expect(upsert).toHaveBeenCalledTimes(1);
});