import { randomBytes, randomUUID } from 'node:crypto';
import { updateInstancePlanCore } from '@/app/api/agents/tools/instance_plan/update/core';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { planStepWriter } from '../plan-step-checkpoint';

jest.mock('@/app/api/agents/tools/instance_plan/update/core', () => ({ updateInstancePlanCore: jest.fn() }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn() } }));
const rpc = jest.mocked(supabaseAdmin.rpc), update = jest.mocked(updateInstancePlanCore), transport = jest.fn();
const v1 = '2026-12-01T00:00:00.000Z', v2 = '2026-12-01T00:00:01.000Z';
const ids = { siteId: randomUUID(), instanceId: randomUUID(), userId: randomUUID(), planId: randomUUID() };
const input = { ...ids, controlActionId: randomUUID(), summary: 'Original source was withdrawn.' };
const orphan = { site_id: ids.siteId, instance_id: ids.instanceId, user_id: ids.userId, plan_id: ids.planId, claim_id: randomUUID() };
const stepId = 'step-1';
const ack = { outcome: 'cancelled', plan_id: ids.planId, step_id: stepId, execution_id: input.controlActionId };
beforeEach(() => {
  update.mockReset().mockResolvedValue({ success: true, data: { updated_at: v2 } });
  transport.mockReset();
  rpc.mockReset().mockImplementation(() => ({ abortSignal: transport }) as never);
});

it('cancels the selected step on its last acknowledged revision; sends only scoped, redacted arguments', async () => {
  transport.mockResolvedValue({ data: ack, error: null });
  const save = planStepWriter(v1, stepId);
  await save({}, 'start');
  const url = new URL('https://source.example.test/resource');
  const password = randomBytes(24).toString('hex'), user = randomBytes(10).toString('hex'), token = randomBytes(32).toString('hex');
  url.username = user; url.password = password;
  const summary = `Source retired. ${url} Bearer ${token}\n${'x'.repeat(3000)}`;
  await expect(save.cancel({ ...input, summary })).resolves.toBe('cancelled');
  expect(rpc).toHaveBeenCalledTimes(1);
  const safe = (rpc.mock.calls[0][1] as any).p_summary;
  expect(safe).toMatch(/Source retired/); expect(safe.length).toBe(2000);
  for (const value of [password,user,token,'\n']) expect(safe).not.toContain(value);
  expect(rpc).toHaveBeenCalledWith('cancel_assistant_plan_execution', { p_plan_id: ids.planId, p_step_id: stepId,
    p_site_id: ids.siteId, p_instance_id: ids.instanceId, p_user_id: ids.userId, p_action_id: input.controlActionId,
    p_claim_id: null, p_expected_updated_at: v2, p_summary: safe });
  await expect(save({}, 'delayed write')).rejects.toThrow('already attempted');
  expect(update).toHaveBeenCalledTimes(1);
});

it('returns a scoped denial, not cancelled; ordinary revision-checked pause remains possible', async () => {
  transport.mockResolvedValue({ data: { ...ack, outcome: 'denied', execution_id: orphan.claim_id }, error: null });
  const check = jest.fn().mockResolvedValue(undefined);
  const save = planStepWriter(v1, stepId, orphan, check);
  await expect(save.cancel({ ...input, controlActionId: undefined })).resolves.toBe('denied');
  expect(check).toHaveBeenCalledTimes(1);
  expect(rpc).toHaveBeenCalledWith('cancel_assistant_plan_execution', expect.objectContaining({ p_action_id: null,
    p_claim_id: orphan.claim_id, p_expected_updated_at: v1 }));
  expect(update).not.toHaveBeenCalled();
  await expect(save.cancel({ ...input, controlActionId: undefined })).rejects.toThrow('already attempted');
  await expect(save({ status: 'in_progress' }, 'continue')).rejects.toThrow('already attempted');
  await save({ status: 'paused' }, 'pause');
  await expect(save({ status: 'paused' }, 'duplicate pause')).rejects.toThrow('already attempted');
  expect(update).toHaveBeenCalledWith({ status: 'paused' }, { trustedRunner: true, expectedUpdatedAt: v1, orphanActorId: ids.userId });
  expect(check).toHaveBeenCalledTimes(2);
});

it('never upgrades an unbound legacy harness, even when supplied with a valid plan, actor and revision', async () => {
  await expect(planStepWriter(v1, stepId).cancel({ ...input, controlActionId: undefined })).resolves.toBe('denied');
  expect(rpc).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
});

it('does not grant plan or step cancellation through the ordinary checkpoint writer', async () => {
  const save = planStepWriter(v1, stepId);
  await expect(save({ status: 'cancelled' }, 'shortcut')).rejects.toThrow('scoped execution receipt');
  await expect(save({ steps: [{ id: stepId, status:'cancelled' }] }, 'shortcut')).rejects.toThrow('scoped execution receipt');
  expect(rpc).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
});

it.each([['lost claim', { ...orphan, plan_id: randomUUID() }, undefined],
  ['mixed authorities', orphan, input.controlActionId], ['malformed action', undefined, '']] as const)(
  'rejects %s before sending a mutation', async (_name, claim, controlActionId) => {
    await expect(planStepWriter(v1, stepId, claim, async () => {}).cancel({ ...input, controlActionId })).rejects.toThrow('scope');
    expect(rpc).not.toHaveBeenCalled();
  });

it('requires a live lock check for an orphan', async () => {
  await expect(planStepWriter(v1, stepId, orphan).cancel({ ...input, controlActionId: undefined })).rejects.toThrow('guard');
  await expect(planStepWriter(v1, stepId, orphan, async () => { throw new Error('lock lost'); })
    .cancel({ ...input, controlActionId: undefined })).rejects.toThrow('lock lost');
  expect(rpc).not.toHaveBeenCalled();
});

it.each([null, { outcome: 'denied' }, { ...ack, outcome: 'conflict' }, { ...ack, execution_id: randomUUID() },
  { ...ack, step_id: 'other' }, { ...ack, plan_id: randomUUID() }])('does not accept or retry an unconfirmed reply (%j)', async data => {
  transport.mockResolvedValue({ data, error: null });
  const save = planStepWriter(v1, stepId);
  await expect(save.cancel(input)).rejects.toThrow('not confirmed');
  await expect(save({}, 'fallback')).rejects.toThrow('already attempted');
  await expect(save.cancel(input)).rejects.toThrow('already attempted');
  expect(rpc).toHaveBeenCalledTimes(1); expect(update).not.toHaveBeenCalled();
});

it('surfaces neither a failed response body nor a lost transport acknowledgement; no read or second mutation', async () => {
  transport.mockResolvedValueOnce({ data: ack, error: { code: 'error' } }).mockRejectedValueOnce(new Error('private detail'));
  for (let n = 0; n < 2; n++) await expect(planStepWriter(v1, stepId).cancel(input)).rejects.toThrow(/^Plan cancellation not confirmed; reconciliation required$/);
  expect(rpc).toHaveBeenCalledTimes(2); expect(update).not.toHaveBeenCalled();
});