import { after } from 'next/server';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { getRedisClient } from '@/lib/utils/redis-client';
import { InstanceContextManager } from '@/lib/services/robot-instance/InstanceContextManager';
import { canReadProcurementWorkflowInstanceAsActor } from '@/lib/services/workflow-robot/procurement-access';
import { validateAssistantInferenceAdmission, withAssistantRouting } from '../execution-routing';
import { setUserMessageStatus } from '../user-message-log';
import { completeUserMessageStep } from '../persist-and-fail-steps';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('@/lib/utils/redis-client', () => ({ getRedisClient: jest.fn() }));
jest.mock('@/lib/services/robot-instance/InstanceContextManager', () => ({ InstanceContextManager: jest.fn() }));
jest.mock('@/lib/services/robot-instance/credit-exhaustion', () => ({}));
jest.mock('@/lib/services/workflow-robot/procurement-access', () => ({ canReadProcurementWorkflowInstanceAsActor: jest.fn() }));
jest.mock('../user-message-log', () => ({ setUserMessageStatus: jest.fn() }));
jest.mock('../execution-routing', () => ({ validateAssistantInferenceAdmission: jest.fn(), withAssistantRouting: jest.fn() }));

const work = { instanceId: 'instance', userId: 'actor', cursorLogId: 'cursor', provider: 'openrouter', model: 'pinned',
  routing: { siteId: 'site', payer: 'customer', connectionId: 'connection', credentialVersion: 1, policyVersion: 2 } } as const;
const query = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), maybeSingle: jest.fn() };
const set = jest.fn(), compactHistoryBatch = jest.fn();
const complete = () => completeUserMessageStep('action', 0, undefined, work);
let finish: () => Promise<void>;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.mocked(after).mockImplementation(cb => { finish = cb as () => Promise<void>; });
  jest.mocked(setUserMessageStatus).mockResolvedValue(true);
  jest.mocked(getRedisClient).mockReturnValue({ set } as never);
  set.mockResolvedValue('OK');
  (supabaseAdmin.from as jest.Mock).mockReturnValue(query);
  query.maybeSingle.mockResolvedValue({ data: { id: 'instance' }, error: null });
  jest.mocked(canReadProcurementWorkflowInstanceAsActor).mockResolvedValue(true);
  jest.mocked(validateAssistantInferenceAdmission).mockResolvedValue(true);
  jest.mocked(withAssistantRouting).mockImplementation((_site, _routing, op) => op());
  (InstanceContextManager as jest.Mock).mockImplementation(() => ({ compactHistoryBatch }));
});
afterEach(() => jest.restoreAllMocks());

it('finishes the action before scheduling one pinned, scoped batch; an inference failure cannot change completion', async () => {
  compactHistoryBatch.mockRejectedValueOnce(new Error('private provider failure'));
  await complete();
  expect(jest.mocked(setUserMessageStatus).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(after).mock.invocationCallOrder[0]);
  expect(getRedisClient).not.toHaveBeenCalled();
  expect(compactHistoryBatch).not.toHaveBeenCalled();
  await expect(finish()).resolves.toBeUndefined();
  expect(set).toHaveBeenCalledWith('instance-summary:site:instance:cursor', 'action', 'EX', 900, 'NX');
  expect(query.eq.mock.calls).toEqual([['site_id','site'], ['id','instance'], ['user_id','actor'], ['is_archived',false]]);
  expect(validateAssistantInferenceAdmission).toHaveBeenCalledWith('site', work.routing);
  expect(withAssistantRouting).toHaveBeenCalledWith('site', work.routing, expect.any(Function));
  expect(InstanceContextManager).toHaveBeenCalledWith('instance', 'site');
  expect(compactHistoryBatch).toHaveBeenCalledTimes(1);
  expect(compactHistoryBatch).toHaveBeenCalledWith('openrouter', 'pinned', 'cursor');
  expect(setUserMessageStatus).toHaveBeenCalledTimes(1);
  expect(console.warn).toHaveBeenCalledWith('[InstanceContext] Background summary unavailable');
});

it.each(['contended', 'archived', 'denied', 'unfunded'])('does not summarize when %s', async state => {
  if (state === 'contended') set.mockResolvedValueOnce(null);
  if (state === 'archived') query.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
  if (state === 'denied') jest.mocked(canReadProcurementWorkflowInstanceAsActor).mockResolvedValueOnce(false);
  if (state === 'unfunded') jest.mocked(validateAssistantInferenceAdmission).mockResolvedValueOnce(false);
  await complete();
  await finish();
  expect(compactHistoryBatch).not.toHaveBeenCalled();
});

it('never schedules on unconfirmed completion, continuation or waiting for input', async () => {
  jest.mocked(setUserMessageStatus).mockResolvedValueOnce(false);
  await expect(complete()).rejects.toThrow();
  await completeUserMessageStep('action', 1, undefined, work);
  await completeUserMessageStep('action', 0, 'waiting', work);
  expect(after).not.toHaveBeenCalled();
});

it('does not depend on a post-response lifecycle being available', async () => {
  jest.mocked(after).mockImplementationOnce(() => { throw new Error('Unavailable'); });
  await expect(complete()).resolves.toBeUndefined();
  expect(compactHistoryBatch).not.toHaveBeenCalled();
});