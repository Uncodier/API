import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { NEW_ASK_NAME, scheduleNewAskTitle } from '../new-ask-title';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@/lib/security/assistant-instance-access', () => ({ assistantUserDatabase: jest.fn() }));

const request = new Request('https://example.test');
const scope = { instanceId: randomUUID(), siteId: randomUUID(), userId: randomUUID(), createdRevision: '2026-01-01T10:00:00Z' };
let finishResponse: () => Promise<void>;

function setup() {
  const row: Record<string, unknown> = { id: scope.instanceId, site_id: scope.siteId, user_id: scope.userId,
    updated_at: scope.createdRevision, is_archived: false, name: NEW_ASK_NAME };
  const query = { update: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(),
    abortSignal: jest.fn(async (_signal: AbortSignal) => {
      if (query.eq.mock.calls.every(([field, value]) => row[field] === value)) Object.assign(row, query.update.mock.calls[0][0]);
      return { error: null };
    }) };
  const db = { from: jest.fn(() => query) };
  jest.mocked(assistantUserDatabase).mockReturnValue(db as never);
  return { db, row, query };
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(after).mockImplementation(cb => { finishResponse = cb as () => Promise<void>; });
});
afterEach(() => jest.restoreAllMocks());

it('titles the new conversation after the response, with fixed labels rather than copying private text', async () => {
  const { db, row } = setup();
  const privateText = randomUUID();
  scheduleNewAskTitle(request, scope, `Ayuda de marketing y ventas para ${privateText}`);
  expect(assistantUserDatabase).not.toHaveBeenCalled();
  await finishResponse();
  expect(assistantUserDatabase).toHaveBeenCalledWith(request);
  expect(db.from).toHaveBeenCalledWith('remote_instances');
  expect(row.name).toBe('Marketing Sales');
  expect(row.name).not.toContain(privateText);
});

it('uses a neutral title for unrecognized topics without quoting the first message', async () => {
  const { row } = setup();
  const privateText = randomUUID();
  scheduleNewAskTitle(request, scope, privateText);
  await finishResponse();
  expect(row.name).toMatch(/^Chat · \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  expect(row.name).not.toContain(privateText);
});

it.each([['id', randomUUID()], ['site_id', randomUUID()], ['user_id', randomUUID()], ['name', 'User title'],
  ['updated_at', '2026-01-01T10:01:00Z'], ['is_archived', true]] as const)(
  'does not overwrite a changed %s, including a manual edit back to the default name', async (field, value) => {
    const { row } = setup();
    scheduleNewAskTitle(request, scope, 'marketing');
    row[field] = value;
    const before = { ...row };
    await finishResponse();
    expect(row).toEqual(before);
  });

it('never retries or falls back to privileged access on failure', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const { query } = setup();
  query.abortSignal.mockRejectedValueOnce(new Error('Unavailable'));
  scheduleNewAskTitle(request, scope, 'marketing');
  await expect(finishResponse()).resolves.toBeUndefined();
  expect(query.update).toHaveBeenCalledTimes(1);
  jest.mocked(after).mockImplementationOnce(() => { throw new Error('Request lifecycle unavailable'); });
  expect(() => scheduleNewAskTitle(request, scope, 'marketing')).not.toThrow();
  expect(query.update).toHaveBeenCalledTimes(1);
});