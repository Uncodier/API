import { supabaseAdmin } from '@/lib/database/supabase-client';
import { start } from 'workflow/api';
import { assertNodeContextHasNode } from '@/app/api/robots/instance/assistant/node-context-boundary';
import { insertUserActionLog } from '@/app/api/robots/instance/assistant/user-message-log';
import { resetRequirementOnUserAction } from '@/lib/services/requirement-cron-reset';
import {
  groupOldestPendingByInstance,
  isInstanceIdleFromLogs,
  processPendingWorkTick,
  processPendingWorkSignal,
  startPendingAssistant,
  type PendingWorkRow,
} from '../pending-work';

jest.mock('@/lib/database/supabase-client', () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

jest.mock('@/lib/security/tool-request-principal', () => ({ canToolPrincipalAccessSite: jest.fn(async () => true) }));
jest.mock('@/app/api/robots/instance/assistant/execution-routing', () => ({ admitAssistantRouting: async () => ({ payer: 'platform', siteId: 'site-1' }) }));

jest.mock('workflow/api', () => ({
  start: jest.fn(),
}));

jest.mock('@/app/api/robots/instance/assistant/workflow', () => ({
  runAssistantWorkflow: jest.fn(),
}));

jest.mock('@/app/api/robots/instance/assistant/user-message-log', () => ({
  insertUserActionLog: jest.fn(async ({ actionId }) => ({ id: actionId })),
  withRetries: (fn: () => Promise<unknown>) => fn(),
}));

jest.mock('@/lib/services/requirement-cron-reset', () => ({
  resetRequirementOnUserAction: jest.fn().mockResolvedValue(undefined),
}));

function createChain(result: { data?: any; error?: any } = { data: null, error: null }) {
  const chain: any = {};
  const self = () => chain;
  chain.select = jest.fn(self);
  chain.eq = jest.fn(self);
  chain.in = jest.fn(self);
  chain.order = jest.fn(self);
  chain.limit = jest.fn().mockResolvedValue(result);
  chain.update = jest.fn(self);
  chain.maybeSingle = jest.fn().mockResolvedValue(result);
  chain.single = jest.fn().mockResolvedValue(result);
  chain.then = (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject);
  return chain;
}

const pendingRow: PendingWorkRow = {
  id: 'pending-1',
  instance_id: 'inst-1',
  site_id: 'site-1',
  user_id: 'user-1',
  message: 'do this next',
  activity: 'ask',
  context: { mediaType: 'text' },
  system_prompt: 'answer',
  status: 'pending',
};
const claimedRow = { ...pendingRow, status: 'claimed' as const, actor_verified: true, claimed_at: new Date().toISOString() };
const admission = { id: pendingRow.id, user_id: pendingRow.user_id, actor_verified: true };

describe('pending work helpers', () => {
  it('treats a running user_action as busy', () => {
    expect(isInstanceIdleFromLogs([
      { log_type: 'user_action', details: { status: 'running' } },
    ])).toBe(false);
    expect(isInstanceIdleFromLogs([
      { log_type: 'user_action', details: { status: 'stopped' } },
    ])).toBe(true);
  });

  it('keeps the oldest pending row per instance', () => {
    const rows = [
      { ...pendingRow, id: 'a', instance_id: 'inst-1' },
      { ...pendingRow, id: 'b', instance_id: 'inst-1' },
      { ...pendingRow, id: 'c', instance_id: 'inst-2' },
    ];
    expect(groupOldestPendingByInstance(rows).map((row) => row.id)).toEqual(['a', 'c']);
  });

  it('prefers an in-flight claimed row over a newer pending one', () => {
    const rows = [
      { ...pendingRow, id: 'pending-new', instance_id: 'inst-1', status: 'pending' as const },
      { ...pendingRow, id: 'claimed-old', instance_id: 'inst-1', status: 'claimed' as const },
    ];
    expect(groupOldestPendingByInstance(rows).map((row) => row.id)).toEqual(['claimed-old']);
  });
});

describe('processPendingWorkTick', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('omits busy instances without claiming or starting', async () => {
    (supabaseAdmin.from as jest.Mock)
      .mockReturnValueOnce(createChain({ data: [pendingRow], error: null }))
      .mockReturnValueOnce(createChain({
        data: [{ log_type: 'user_action', details: { status: 'running' } }],
        error: null,
      }));

    const results = await processPendingWorkTick();

    expect(results).toEqual([]);
    expect(start).not.toHaveBeenCalled();
  });

  it('claims and starts the oldest pending row when idle', async () => {
    const claimed = claimedRow;
    (supabaseAdmin.from as jest.Mock)
      .mockReturnValueOnce(createChain({ data: [pendingRow], error: null }))
      .mockReturnValueOnce(createChain({ data: [], error: null }))
      .mockReturnValueOnce(createChain({ data: claimed, error: null }))
      .mockReturnValueOnce(createChain({ data: admission, error: null }))
      .mockReturnValueOnce(createChain({
        data: { site_id: 'site-1', user_id: 'user-1', status: 'running' },
        error: null,
      }))
      .mockReturnValueOnce(createChain({ data: { id: pendingRow.id, status: 'sent' }, error: null }));

    (start as jest.Mock).mockResolvedValue({ runId: 'run-1' });

    const results = await processPendingWorkTick();

    expect(results).toEqual([{ instance_id: 'inst-1', status: 'sent' }]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(['inst-1', 'do this next', 'site-1', 'user-1'])
    );
  });
  it('never requeues an ambiguous workflow.start or reuses a previously claimed row from the fallback', async () => {
    const finish = createChain({ data: null });
    (supabaseAdmin.from as jest.Mock)
      .mockReturnValueOnce(createChain({ data: [pendingRow] })).mockReturnValueOnce(createChain({ data: [] }))
      .mockReturnValueOnce(createChain({ data: claimedRow })).mockReturnValueOnce(createChain({ data: admission }))
      .mockReturnValueOnce(createChain({ data: { site_id: claimedRow.site_id, user_id: claimedRow.user_id } }))
      .mockReturnValueOnce(createChain({ data: [claimedRow] })).mockReturnValue(finish);
    (start as jest.Mock).mockRejectedValueOnce(new Error('Ambiguous workflow transport'));
    expect(await processPendingWorkTick()).toEqual([{ instance_id: pendingRow.instance_id, status: 'unconfirmed' }]);
    expect(await processPendingWorkTick()).toEqual([]);
    expect(start).toHaveBeenCalledTimes(1); expect(finish.update).not.toHaveBeenCalled();
  });

  it.each(['event','sweep'] as const)('A8: dispatches one winning claim despite duplicate events and a lost notification (%s)', async winner => {
    const original = process.env;
    const rpc = jest.fn(async (name: string) => {
      const signal = name === 'claim_ready_pending_work';
      const granted = (winner === 'event' ? signal : !signal) && !issued;
      if (granted) issued = true;
      return { data: granted ? [claimedRow] : [], error: null };
    });
    let issued = false;
    Object.assign(supabaseAdmin, { rpc });
    const event = () => processPendingWorkSignal(pendingRow.site_id,pendingRow.instance_id);
    try {
      process.env = {...original, ASSISTANT_PENDING_REHEARSAL:'0'};
      expect(await event()).toEqual([]); expect(rpc).not.toHaveBeenCalled();
      process.env.ASSISTANT_PENDING_REHEARSAL = '1';
      (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(createChain({data:admission}))
        .mockReturnValueOnce(createChain({data:{site_id:pendingRow.site_id,user_id:pendingRow.user_id}}))
        .mockReturnValueOnce(createChain({data:{id:pendingRow.id,status:'sent'}}));
      (start as jest.Mock).mockResolvedValueOnce({runId:'run'});
      const results = await Promise.all([event(),event(),processPendingWorkTick()]);
      expect(results.flat()).toEqual([{instance_id: pendingRow.instance_id,status:'sent'}]);
      expect(start).toHaveBeenCalledTimes(1);
      expect(insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({actionId:pendingRow.id}));
      expect(rpc).toHaveBeenCalledWith('claim_ready_pending_work',{p_site:pendingRow.site_id,p_instance:pendingRow.instance_id,p_limit:1});
    } finally { process.env=original; Reflect.deleteProperty(supabaseAdmin,'rpc'); }
  });

  it('does not use fallback after a lost claim ACK', async () => {
    Object.assign(supabaseAdmin, { rpc: jest.fn().mockRejectedValue(Error('lost reply')) });
    try {
      await expect(processPendingWorkTick()).rejects.toThrow();
      expect(supabaseAdmin.from).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    } finally { Reflect.deleteProperty(supabaseAdmin,'rpc'); }
  });
});

describe('queued conversational output preferences', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(['text', 'image', 'video', 'audio', 'audience'])('forwards %s preferences through the workflow node boundary without a node ID', async mediaType => {
    const context = { mediaType, output_type: mediaType, parameters: { tone: 'friendly' },
      selected_context: { records: ['selected-record'] }, expected_results_amount: 3 };
    (supabaseAdmin.from as jest.Mock)
      .mockReturnValueOnce(createChain({ data: admission, error: null }))
      .mockReturnValueOnce(createChain({
      data: { site_id: pendingRow.site_id, user_id: pendingRow.user_id, status: 'paused' }, error: null,
    }));
    (start as jest.Mock).mockImplementation(async (_workflow, args) => {
      // Exercise the real boundary used by durable preparation on queued args.
      assertNodeContextHasNode(args[11], args[9]);
      return { runId: 'queued-run' };
    });

    await startPendingAssistant({ ...claimedRow, context });

    expect(start).toHaveBeenCalledTimes(1);
    const args = (start as jest.Mock).mock.calls[0][1];
    expect(args[0]).toBe(pendingRow.instance_id);
    expect(args[9]).toBeUndefined();
    expect(args[10]).toBe(3);
    expect(JSON.parse(args[11])).toEqual(context);
    expect(args[13]).toEqual({ userMessageLogId: pendingRow.id, executionMode: 'direct', executionRouting: { payer: 'platform', siteId: 'site-1' }, callerSource: 'background' });
    expect(insertUserActionLog).toHaveBeenCalledTimes(1);
    expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  });

  it('rejects a pending row whose site differs from its instance before persisting or starting', async () => {
    (supabaseAdmin.from as jest.Mock)
      .mockReturnValueOnce(createChain({ data: admission, error: null }))
      .mockReturnValueOnce(createChain({
      data: { site_id: 'other-site', user_id: pendingRow.user_id, status: 'running' }, error: null,
    }));
    await expect(startPendingAssistant(claimedRow)).rejects.toThrow('scope mismatch');
    expect(insertUserActionLog).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('does not let a queued Ask turn acquire harness ownership from a plan-shaped system prompt', async () => {
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(createChain({ data: admission }))
      .mockReturnValueOnce(createChain({ data: { site_id: claimedRow.site_id, user_id: claimedRow.user_id } }));
    await startPendingAssistant({ ...claimedRow, activity: 'ask', system_prompt: 'plan' });
    expect((start as jest.Mock).mock.calls[0][1][13]).toMatchObject({ executionMode: 'direct', callerSource: 'background' });
  });

  it('preserves the legacy explicit Plan action without resetting its requirement', async () => {
    (supabaseAdmin.from as jest.Mock)
      .mockReturnValueOnce(createChain({ data: admission, error: null }))
      .mockReturnValueOnce(createChain({
      data: { site_id: pendingRow.site_id, user_id: pendingRow.user_id, status: 'running' }, error: null,
    }));
    await startPendingAssistant({ ...claimedRow, activity: 'plan', system_prompt: 'plan' });
    expect((start as jest.Mock).mock.calls[0][1][13]).toEqual({ userMessageLogId: pendingRow.id, executionMode: 'harness', executionRouting: { payer: 'platform', siteId: 'site-1' }, callerSource: 'background' });
    expect(resetRequirementOnUserAction).not.toHaveBeenCalled();
  });

  it.each([['medium', 'medium'], ['astra-max', 'astra-max'], [null, 'astra-low']])('pins the queued Ask snapshot %s and instance model after a preference change', async (queued, expected) => {
    const instance = createChain({ data: { site_id: claimedRow.site_id, user_id: claimedRow.user_id, reasoning_effort: 'high' } });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(createChain({ data: { ...admission, reasoning_effort: queued } }))
      .mockReturnValueOnce(instance);
    await startPendingAssistant(claimedRow);
    expect(instance.select).not.toHaveBeenCalledWith(expect.stringContaining('reasoning_effort'));
    expect((start as jest.Mock).mock.calls[0][1][13]).toMatchObject({ reasoningEffort: expected, modelProfile: 'instance-assistant' });
    expect(insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ reasoningEffort: expected }) }));
  });

  it('never applies a queued preference to another owner', async () => {
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(createChain({ data: { ...admission, reasoning_effort: 'high' } }))
      .mockReturnValueOnce(createChain({ data: { site_id: claimedRow.site_id, user_id: 'other' } }));
    await startPendingAssistant(claimedRow);
    expect((start as jest.Mock).mock.calls[0][1][13].reasoningEffort).toBe('medium');
  });

  it('pins the same objective version on an authorized queued Ask', async()=>{
    const prior=process.env.ASSISTANT_OBJECTIVE_SITES;
    try {
      process.env.ASSISTANT_OBJECTIVE_SITES=claimedRow.site_id;
      (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(createChain({data:admission}))
        .mockReturnValueOnce(createChain({data:{site_id:claimedRow.site_id,user_id:claimedRow.user_id}}));
      await startPendingAssistant(claimedRow);
      expect((start as jest.Mock).mock.calls[0][1][13]).toMatchObject({askReview:'v2',reasoningEffort:'astra-low'});
    } finally {
      if (prior===undefined) delete process.env.ASSISTANT_OBJECTIVE_SITES;
      else process.env.ASSISTANT_OBJECTIVE_SITES=prior;
    }
  });
});
