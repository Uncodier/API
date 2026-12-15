import { randomUUID } from 'node:crypto';
import { assertOrphanActive } from '../orphan-step-guard';
import { renewPlanLock } from '../plan-lock-renewal';
import { supabaseAdmin } from '@/lib/database/supabase-client';

jest.mock('@/lib/database/supabase-client', () => ({supabaseAdmin: {rpc:jest.fn()}}));
jest.mock('../plan-lock-renewal', () => ({renewPlanLock:jest.fn()}));
const rpc = supabaseAdmin.rpc as jest.Mock, renew = jest.mocked(renewPlanLock);
const claim = {site_id:randomUUID(), user_id:randomUUID(), plan_id:randomUUID(), instance_id:randomUUID(), claim_id:randomUUID()}, token = randomUUID();
beforeEach(() => { rpc.mockReset(); renew.mockReset().mockResolvedValue(true); });
it('rechecks the same lock and claim after contention, without dispatching any tool', async () => {
  rpc.mockResolvedValueOnce({data:false}).mockResolvedValueOnce({data:true});
  await assertOrphanActive(claim, token);
  expect(renew.mock.calls).toEqual(Array(2).fill([claim.plan_id, token]));
  expect(rpc.mock.calls).toEqual(Array(2).fill(['orphan_plan_claim_active', {p_plan_id:claim.plan_id,p_claim_id:claim.claim_id}]));
});
it('never proceeds on persistent failure or after the lock was lost during backoff', async () => {
  rpc.mockResolvedValue({data:false});
  await expect(assertOrphanActive(claim,token)).rejects.toThrow('claim inactive');
  expect(rpc).toHaveBeenCalledTimes(2);
  renew.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(assertOrphanActive(claim,token)).rejects.toThrow('lock lost');
  expect(rpc).toHaveBeenCalledTimes(3);
});
