import { randomUUID } from 'node:crypto';
import { getRun } from 'workflow/api';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { bindQueueRun, reconcileQueue } from '@/lib/services/robot-instance/queue-reconciliation';

jest.mock('workflow/api', () => ({ getRun: jest.fn() }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn(), from: jest.fn() } }));

const row = { action_id:randomUUID(), run_id:'run1', instance_id:randomUUID(), user_id:randomUUID(), site_id:randomUUID(), kind:'direct' };
const revision = randomUUID();
const rpc = supabaseAdmin.rpc as jest.Mock;
const settle = jest.fn();
const query = { select:jest.fn().mockReturnThis(), eq:jest.fn().mockReturnThis(), abortSignal:jest.fn().mockReturnThis(), maybeSingle:jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  (supabaseAdmin.from as jest.Mock).mockReturnValue(query);
  rpc.mockImplementation((name:string,args:unknown) => ({abortSignal:async () => {
    if (name==='reconcile_queue_claims') return {data:1};
    if (name==='due_queue_runs') return {data:[row]};
    if (name==='settle_queue_action') settle(args);
    return {data:true};
  }}));
});

it('records an exact dispatch reference, not a transcript', async () => {
  await bindQueueRun(row.action_id, row.run_id, 'queue');
  expect(rpc).toHaveBeenCalledWith('bind_queue_run',{p_action:row.action_id,p_run:'run1',p_kind:'queue'});
});

it.each(['running','failed','cancelled','standby','unconfirmed','continuing','wrong instance','in flight','uncertain','new generation','completed'])
  ('never replays a run or confuses an SDK terminal state with completion: %s', async mode => {
    row.kind = mode==='standby' ? 'standby' : 'direct';
    const status = mode==='standby' ? 'failed' : ['running','failed','cancelled'].includes(mode) ? mode : 'completed';
    (getRun as jest.Mock).mockReturnValue({status:Promise.resolve(status),returnValue:Promise.resolve({
      instance_id:mode==='wrong instance'?randomUUID():row.instance_id,
      execution_status:['unconfirmed','continuing'].includes(mode)?mode:'conversation_completed',
    })});
    query.maybeSingle.mockResolvedValue({data:{details:{status:'running',prompt_source:'assistant_route',execution_mode:'direct',
      assistant_recovery:{version:1,revision,messages:[],inFlight:mode==='in flight',respawnCount:mode==='new generation'?1:0,
        ...(mode==='uncertain' && {uncertainToolEffect:true}),
        execution:{executionMode:'direct',callerSource:'interactive',customTools:[],useSdkTools:false}}}}});
    const result = await reconcileQueue();
    expect(getRun).toHaveBeenCalledWith('run1');
    const eligible = ['completed','failed','cancelled'].includes(mode);
    expect(result).toEqual({claims:1,settled:eligible?1:0,unavailable:0});
    if (!eligible) expect(settle).not.toHaveBeenCalled();
    else expect(settle).toHaveBeenCalledWith({p_site:row.site_id,p_actor:row.user_id,p_instance:row.instance_id,
      p_action:row.action_id,p_revision:revision,p_run:'run1',p_status:mode==='completed'?'completed':'paused'});
  });