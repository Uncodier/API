import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { controlAssistantPlan, confirmedPlanControlStart } from '../plan-control-store';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn() } }));
const rpc = jest.mocked(supabaseAdmin.rpc);
const transport = jest.fn();
const source = { siteId: randomUUID(), instanceId: randomUUID(), actionId: randomUUID(), userId: randomUUID() };
const planId = randomUUID();
beforeEach(() => { transport.mockReset(); rpc.mockReset().mockImplementation(() => ({ abortSignal:transport }) as never); });

it.each([['start','start_requested'],['pause','paused'],['pause','already_paused'],['cancel','cancelled'],
  ['cancel','already_cancelled']] as const)('returns only the scoped, allowlisted receipt for %s / %s', async (command,outcome) => {
  transport.mockResolvedValue({ data: { outcome, plan_id: planId, extra: 'private' }, error: null });
  const receipt = await controlAssistantPlan(source, planId, command);
  expect(rpc).toHaveBeenCalledWith('control_assistant_instance_plan', { p_site_id:source.siteId, p_instance_id:source.instanceId,
    p_action_id:source.actionId, p_user_id:source.userId, p_plan_id:planId, p_command:command });
  expect(receipt).toEqual({ success:true, plan_id:planId, outcome, message: expect.any(String) });
  expect(transport).toHaveBeenCalledWith(expect.any(AbortSignal));
});

it.each(['busy','denied','not_runnable','conflict'])('reports %s truthfully without publishing the resource', async outcome => {
  transport.mockResolvedValue({ data: { outcome, plan_id: randomUUID() }, error:null });
  expect(await controlAssistantPlan(source, planId,'pause')).toEqual({ success:false, outcome, message:expect.any(String) });
  expect(rpc).toHaveBeenCalledTimes(1);
});

it.each([null, { outcome:'cancelled',plan_id:planId }, { outcome:'start_requested',plan_id:randomUUID() },
  { success:true, code:'ok' }])('never confirms a mismatched or malformed acknowledgement (%j)', async data => {
  transport.mockResolvedValue({ data, error:null });
  expect(await controlAssistantPlan(source, planId,'start')).toMatchObject({ success:false, automatic_retry:false, code:'TOOL_OUTCOME_UNKNOWN' });
  expect(await confirmedPlanControlStart(source,planId)).toBe(false);
});

it('reads the protected receipt independently; never replays writes on an uncertain or lost response', async () => {
  transport.mockRejectedValueOnce(new Error('private database detail'));
  transport.mockResolvedValueOnce({ data:null, error:null });
  const result = await controlAssistantPlan(source, planId, 'start');
  expect(result).toMatchObject({ success:false, automatic_retry:false });
  expect(JSON.stringify(result)).not.toContain('private database detail');
  expect(rpc.mock.calls.map(([name]) => name)).toEqual(['control_assistant_instance_plan','read_assistant_plan_control']);
  transport.mockResolvedValueOnce({data:{outcome:'start_requested',plan_id:planId},error:null});
  expect(await confirmedPlanControlStart(source,planId)).toBe(true);
  expect(rpc).toHaveBeenLastCalledWith('read_assistant_plan_control', { p_site_id:source.siteId, p_instance_id:source.instanceId,
    p_action_id:source.actionId, p_user_id:source.userId });
});

it.each([['cancel','cancelled'],['pause','paused'],['start','start_requested']] as const)(
  'recovers a committed %s from this action after a lost reply without issuing another command', async (command,outcome) => {
    transport.mockResolvedValueOnce({data:null,error:{code:'timeout'}})
      .mockResolvedValueOnce({data:{plan_id:planId,outcome},error:null});
    expect(await controlAssistantPlan(source,planId,command)).toMatchObject({success:true,plan_id:planId,outcome});
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['control_assistant_instance_plan','read_assistant_plan_control']);
  });

it('rejects malformed scope and target before opening a privileged connection', async () => {
  expect(await controlAssistantPlan({...source,userId:''}, planId, 'start')).toMatchObject({success:false, outcome:'denied'});
  expect(await confirmedPlanControlStart(source,'unknown')).toBe(false);
  expect(rpc).not.toHaveBeenCalled();
});