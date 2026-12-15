import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { pauseInterruptedAssistantStep } from '../interrupted-pause-step';
import { interruptedPauseMessage } from '../interrupted-pause-policy';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn() } }));

const scope = { instanceId: randomUUID(), siteId: randomUUID(), userId: randomUUID(), userMessageLogId: randomUUID(), generation: 2 };
const query = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), maybeSingle: jest.fn() };
const rpc = supabaseAdmin.rpc as jest.Mock;
const revision = randomUUID();

beforeEach(() => {
  jest.clearAllMocks();
  (supabaseAdmin.from as jest.Mock).mockReturnValue(query);
  query.maybeSingle.mockResolvedValue({ data: { revision } });
});

it.each(['paused', 'superseded', 'unconfirmed'])('returns a confirmed %s result from the scoped transaction', async data => {
  rpc.mockResolvedValue({ data });
  await expect(pauseInterruptedAssistantStep(scope, 'recovery_exhausted')).resolves.toBe(data);
  expect(query.select).toHaveBeenCalledWith('revision:details->assistant_recovery->>revision');
  expect(query.eq.mock.calls).toEqual([['id',scope.userMessageLogId], ['instance_id',scope.instanceId],
    ['site_id',scope.siteId], ['user_id',scope.userId], ['log_type','user_action'], ['trusted_user_action',true]]);
  expect(rpc).toHaveBeenCalledWith('pause_interrupted_assistant_turn', {
    p_action: scope.userMessageLogId, p_instance: scope.instanceId, p_site: scope.siteId, p_user: scope.userId,
    p_revision: revision, p_generation: 2, p_reason: 'recovery_exhausted', p_message: interruptedPauseMessage('recovery_exhausted'),
  });
});

it('never infers a successful pause or writes a fallback after loss of authority/storage', async () => {
  query.maybeSingle.mockResolvedValueOnce({ data: null }).mockResolvedValueOnce({ data: {} }).mockRejectedValueOnce(new Error('offline'));
  await expect(pauseInterruptedAssistantStep(scope, 'provider_unavailable')).resolves.toBe('superseded');
  await expect(pauseInterruptedAssistantStep(scope, 'provider_unavailable')).resolves.toBe('unconfirmed');
  await expect(pauseInterruptedAssistantStep(scope, 'provider_unavailable')).resolves.toBe('unconfirmed');
  await expect(pauseInterruptedAssistantStep(scope, 'untrusted detail' as never)).resolves.toBe('unconfirmed');
  expect(rpc).not.toHaveBeenCalled();
  rpc.mockResolvedValueOnce({ error: { message: 'unavailable' } }).mockRejectedValueOnce(new Error('response lost'));
  await expect(pauseInterruptedAssistantStep(scope, 'provider_unavailable')).resolves.toBe('unconfirmed');
  await expect(pauseInterruptedAssistantStep(scope, 'provider_unavailable')).resolves.toBe('unconfirmed');
  expect(rpc).toHaveBeenCalledTimes(2);
});