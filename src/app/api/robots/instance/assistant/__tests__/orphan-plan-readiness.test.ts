import { randomUUID } from 'node:crypto';
import { orphanEnrollmentAction } from '@/app/api/agents/tools/instance_plan/orphan-enrollment';
import { offerOrphanPlanEnrollment } from '../orphan-plan-readiness';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import { notifyEnrolledPlans } from '../enrollment-event';
import { start } from 'workflow/api';
import { runOrphanPlan } from '@/app/api/cron/orphan-plans/workflow';

jest.mock('workflow/api',()=>({start:jest.fn()}));
jest.mock('@/app/api/cron/orphan-plans/workflow',()=>({runOrphanPlan:jest.fn()}));

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn() } }));
const rpc = supabaseAdmin.rpc as jest.Mock;
const source = { siteId: randomUUID(), instanceId: randomUUID(), userId: randomUUID(), actionId: randomUUID() };
const row = { id: randomUUID(), status: 'pending' };
function fixture(data = row) {
  const save = jest.fn(async () => ({ success: true, data }));
  const plan: RoutedTool = { name: 'instance_plan', parameters: { properties: {} }, description: '', execute: save };
  const queued=jest.fn();
  offerOrphanPlanEnrollment(plan, source, queued);
  return { save, plan, queued };
}
beforeEach(() => rpc.mockReset());

test.each([undefined, false])('saving without a true readiness flag does not enroll: %s', async flag => {
  const { plan } = fixture();
  expect(await plan.execute({ action: 'create', ready_for_execution: flag })).toEqual({ success: true, data: row });
  expect(rpc).not.toHaveBeenCalled();
});
test.each([{ action: 'update' }, { action: 'list' }, { action: 'create', is_template: true },
  { action: 'create', triggers: [{}] }])('readiness never enrolls an old plan or a workflow: %j', async args => {
  const { plan, save } = fixture();
  await expect(plan.execute({ ...args, ready_for_execution: true })).rejects.toThrow('Only a new one-off plan');
  expect(save).not.toHaveBeenCalled(); expect(rpc).not.toHaveBeenCalled();
});
test.each([[true, 'queued'], [false, 'not_queued'], [null, 'unconfirmed']] as const)(
  'uses the ID returned by creation, never the proposed ID, and reports enrollment separately: %s', async (data, scheduling) => {
    const { plan, save, queued } = fixture(), args = { action: 'create', plan_id: randomUUID() };
    rpc.mockReturnValue({ abortSignal: () => ({ data, error: null }) });
    expect(await plan.execute({ ...args, ready_for_execution: true })).toMatchObject({ data: row, success: true, scheduling });
    expect(save).toHaveBeenCalledTimes(1); expect(save).toHaveBeenCalledWith({ ...args, [orphanEnrollmentAction]: source.actionId });
    expect(queued.mock.calls).toEqual(data?[[row.id]]:[]);
    expect(start).not.toHaveBeenCalled();
    expect(rpc.mock.calls).toEqual([['enqueue_ready_orphan_plan', { p_plan_id: row.id, p_site_id: source.siteId,
      p_instance_id: source.instanceId, p_user_id: source.userId, p_action_id: source.actionId }]]);
  });

test('A8: notification uses only the enrolled ID, no polling or fallback start on a lost acknowledgement',async()=>{
  const env=process.env;
  try {
    process.env={...env,ASSISTANT_ENROLLMENT_REHEARSAL:'0'};
    await notifyEnrolledPlans([row.id]);
    expect(start).not.toHaveBeenCalled();
    process.env={...env,NODE_ENV:'production',VERCEL_ENV:'production',ASSISTANT_LIVE_FEATURES:'enrollment'};
    (start as jest.Mock).mockRejectedValueOnce(Error('Lost acknowledgement'));
    await notifyEnrolledPlans([row.id,'bad-id',row.id]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(runOrphanPlan,[row.id]);
    expect(rpc).not.toHaveBeenCalled();
  } finally {process.env=env;}
});
