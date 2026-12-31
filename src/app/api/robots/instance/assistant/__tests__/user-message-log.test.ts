import { insertUserActionLog, markRemoteInstanceError, setUserMessageStatus, withRetries } from '../user-message-log';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { randomBytes, randomUUID } from 'node:crypto';
import { ASSISTANT_FAILURE_MESSAGE } from '@/lib/services/robot-instance/assistant-failure-policy';

jest.mock('@/lib/database/supabase-client', () => ({
  supabaseAdmin: {
    from: jest.fn(),
  },
}));

function createChain(result: { data?: any; error?: any } = {}) {
  const chain: any = {};
  chain.select = jest.fn().mockReturnValue(chain);
  chain.eq = jest.fn().mockReturnValue(chain);
  chain.gte = jest.fn().mockReturnValue(chain);
  chain.limit = jest.fn().mockResolvedValue(result);
  chain.insert = jest.fn().mockReturnValue(chain);
  chain.update = jest.fn().mockReturnValue(chain);
  chain.single = jest.fn().mockResolvedValue(result);
  chain.maybeSingle = jest.fn().mockResolvedValue(result);
  chain.then = (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject);
  return chain;
}

describe('insertUserActionLog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the existing log id when a recent duplicate exists', async () => {
    const lookup = createChain({ data: [{ id: 'existing-1' }], error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValue(lookup);

    const result = await insertUserActionLog({
      instanceId: 'inst-1',
      siteId: 'site-1',
      userId: 'user-1',
      message: 'hello',
    });

    expect(result).toEqual({ id: 'existing-1' });
    expect(lookup.insert).not.toHaveBeenCalled();
  });

  it.each([true,false])('preserves the definite database refusal without replaying an insert (keyed=%s)', async keyed => {
    const db = createChain({ data:null, error:{ code:'P0001',message:'plan_execution_busy' } });
    jest.mocked(supabaseAdmin.from).mockReturnValue(db);
    await expect(insertUserActionLog({ instanceId:randomUUID(), siteId:randomUUID(), userId:randomUUID(),
      message:'New work', skipDuplicateCheck:true, ...(keyed && {actionId:randomUUID()}) })).rejects.toThrow(/^plan_execution_busy$/);
    expect(db.insert).toHaveBeenCalledTimes(1); expect(db.update).not.toHaveBeenCalled();
  });

  it('inserts a user_action log and throws when the insert fails', async () => {
    const lookup = createChain({ data: [], error: null });
    const insertChain = createChain({ data: null, error: { message: 'db down' } });
    (supabaseAdmin.from as jest.Mock)
      .mockReturnValueOnce(lookup)
      .mockReturnValueOnce(insertChain);

    await expect(
      insertUserActionLog({
        instanceId: 'inst-1',
        siteId: 'site-1',
        message: 'hello',
      })
    ).rejects.toThrow('Failed to persist user message: db down');
  });

  it('inserts a user_action log when none exists', async () => {
    const lookup = createChain({ data: [], error: null });
    const insertChain = createChain({ data: { id: 'new-1' }, error: null });
    (supabaseAdmin.from as jest.Mock)
      .mockReturnValueOnce(lookup)
      .mockReturnValueOnce(insertChain);

    const result = await insertUserActionLog({
      instanceId: 'inst-1',
      siteId: 'site-1',
      userId: 'user-1',
      message: 'hello',
    });

    expect(result).toEqual({ id: 'new-1' });
    expect(insertChain.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        log_type: 'user_action',
        trusted_user_action: true,
        message: 'hello',
        instance_id: 'inst-1',
        site_id: 'site-1',
        details: expect.objectContaining({
          prompt_source: 'assistant_route',
        }),
      })
    );
  });
});

describe('markRemoteInstanceError', () => {
  it('keeps a verified independent Gear failure action-local and correlates its error', async () => {
    const details = { gear_independent_turn: true, status: 'failed', assistant_recovery: {
      execution: { agentType: 'gear', executionMode: 'direct' }, respawnCount: 0, revision: 'r1',
    } };
    const action = createChain({ data: { details }, error: null });
    const logged = createChain({ error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(action).mockReturnValueOnce(action).mockReturnValueOnce(logged);
    await markRemoteInstanceError({ instanceId: 'instance', siteId: 'site', userId: 'user',
      userMessageLogId: 'own-action', expectedGeneration: 0, errorMessage: 'failed' });
    expect(supabaseAdmin.from).not.toHaveBeenCalledWith('remote_instances');
    for (const pair of [['instance_id', 'instance'], ['site_id', 'site'], ['user_id', 'user'],
      ['trusted_user_action', true]]) expect(action.eq).toHaveBeenCalledWith(...pair);
    expect(logged.insert).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({
      user_message_log_id: 'own-action', source: 'assistant_retry_exhausted',
    }) }));
  });

  it('does not bypass instance failure handling for a forged marker on a non-Gear snapshot', async () => {
    const details = { gear_independent_turn: true, status: 'failed', assistant_recovery: {
      execution: { agentType: 'assistant', executionMode: 'direct' }, respawnCount: 0,
    } };
    const action = createChain({ data: { details }, error: null });
    const updated = createChain({ error: null });
    const logged = createChain({ error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(action).mockReturnValueOnce(action)
      .mockReturnValueOnce(updated).mockReturnValueOnce(logged);
    await markRemoteInstanceError({ instanceId: 'instance', siteId: 'site', userId: 'user',
      userMessageLogId: 'own-action', expectedGeneration: 0, errorMessage: 'failed' });
    expect(updated.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  });

  it('fails closed without a matching trusted action', async () => {
    const action = createChain({ data: null, error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValue(action);
    await expect(markRemoteInstanceError({ instanceId: 'instance', siteId: 'site', userId: 'user',
      userMessageLogId: 'foreign-action', expectedGeneration: 0, errorMessage: 'failed' })).rejects.toThrow('verify');
    expect(action.update).not.toHaveBeenCalled();
    expect(action.insert).not.toHaveBeenCalled();
  });

  it('keeps technical paths out of public text and redacts diagnostic credentials', async () => {
    const credential = randomBytes(24).toString('hex');
    const update = createChain({ error: null });
    const insert = createChain({ error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(update).mockReturnValueOnce(insert);
    await markRemoteInstanceError({ instanceId: 'instance', siteId: 'site',
      errorMessage: `FatalError: step//internal/assistant-turn password=${credential}` });
    const row = insert.insert.mock.calls[0][0];
    expect(row.message).toBe(ASSISTANT_FAILURE_MESSAGE);
    expect(row.message).not.toContain('step//');
    expect(row.details.error).toContain('FatalError');
    expect(JSON.stringify(row)).not.toContain(credential);
  });
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sets remote_instances status to error and writes an error log', async () => {
    const updateChain = createChain({ error: null });
    const insertChain = createChain({ error: null });
    (supabaseAdmin.from as jest.Mock)
      .mockReturnValueOnce(updateChain)
      .mockReturnValueOnce(insertChain);

    await markRemoteInstanceError({
      instanceId: 'inst-1',
      siteId: 'site-1',
      userId: 'user-1',
      errorMessage: 'timeout',
    });

    expect(updateChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error' })
    );
    expect(insertChain.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        log_type: 'error',
        instance_id: 'inst-1',
      })
    );
  });

  it('throws when the instance status update fails', async () => {
    const updateChain = createChain({ error: { message: 'cannot update' } });
    const insertChain = createChain({ error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(updateChain).mockReturnValueOnce(insertChain);

    await expect(
      markRemoteInstanceError({
        instanceId: 'inst-1',
        siteId: 'site-1',
        errorMessage: 'timeout',
      })
    ).rejects.toThrow('Failed to mark robot as error: cannot update');
    expect(insertChain.insert).toHaveBeenCalled();
    expect(updateChain.eq).toHaveBeenCalledWith('site_id', 'site-1');
  });
});

describe('withRetries', () => {
  it('retries a failing function and then succeeds', async () => {
    const fn = jest
      .fn()
      .mockRejectedValueOnce(new Error('fail-1'))
      .mockResolvedValueOnce('ok');

    await expect(withRetries(fn, 3, 1)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('throws after exhausting retries', async () => {
    const fn = jest.fn().mockRejectedValue(new Error('always'));
    await expect(withRetries(fn, 3, 1)).rejects.toThrow('always');
    expect(fn).toHaveBeenCalledTimes(3);
  });
});

describe('setUserMessageStatus', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(['completed','failed'] as const)('settles a live Ask and its in-flight marker without losing effect restrictions: %s',async status=>{
    const revision=randomUUID();
    const snapshot={respawnCount:0,revision,inFlight:true,inFlightKind:'turn',turnId:randomUUID(),inFlightSince:new Date().toISOString(),
      execution:{executionMode:'direct',callerSource:'interactive'},uncertainToolEffect:true,toolObservations:[{outcome:'unknown'}]};
    const details={status:'running',plan_control_session:true,assistant_recovery:snapshot};
    const update=createChain({data:{id:'log'}});
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(createChain({data:{details}})).mockReturnValueOnce(update);
    expect(await setUserMessageStatus('log',status,0,undefined,undefined,snapshot.turnId)).toBe(true);
    const saved=update.update.mock.calls[0][0].details;
    expect(saved).toMatchObject({status,assistant_recovery:{inFlight:false,uncertainToolEffect:true,toolObservations:snapshot.toolObservations}});
    expect(saved.assistant_recovery).not.toHaveProperty('inFlightKind');
    expect(saved.assistant_recovery).not.toHaveProperty('inFlightSince');
    expect(saved.assistant_recovery).not.toHaveProperty('turnId');
    expect(saved.assistant_recovery.revision).not.toBe(revision);
    expect(update.eq).toHaveBeenCalledWith('details->assistant_recovery->>revision',revision);
  });

  it.each(['ack lost','failure ack lost','not committed','cancelled'])('reconciles only the live status write: %s', async mode => {
    const turnId=randomUUID(), revision=randomUUID();
    const details={status:'running',assistant_recovery:{revision,turnId,respawnCount:0,inFlight:true,inFlightKind:'turn',
      execution:{executionMode:'direct',callerSource:'interactive'}}};
    const first=createChain({error:{message:'transport'}}), read=createChain(), second=createChain({data:{id:'log'}});
    read.maybeSingle.mockImplementation(async () => ({data:{details:mode.endsWith('ack lost')?first.update.mock.calls[0][0].details:
      {...details,status:mode==='cancelled'?'cancelled':'running'}}}));
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(createChain({data:{details}})).mockReturnValueOnce(first)
      .mockReturnValueOnce(read).mockReturnValue(second);
    expect(await setUserMessageStatus('log',mode==='failure ack lost'?'failed':'completed',0,undefined,undefined,turnId)).toBe(mode!=='cancelled');
    expect(second.update).toHaveBeenCalledTimes(mode==='not committed'?1:0);
    if (mode==='not committed') {
      expect(second.update.mock.calls).toEqual(first.update.mock.calls);
      expect(second.eq).toHaveBeenCalledWith('details->assistant_recovery->>revision',revision);
    }
  });

  it.each(['completed','failed'] as const)('refuses an older live %s after a different turn acquired the same generation', async status => {
    const snapshot = {respawnCount:0,revision:randomUUID(),inFlight:true,inFlightKind:'turn',turnId:randomUUID(),
      execution:{executionMode:'direct',callerSource:'interactive'}};
    const lookup = createChain({data:{details:{status:'running',assistant_recovery:snapshot}}});
    (supabaseAdmin.from as jest.Mock).mockReturnValue(lookup);
    expect(await setUserMessageStatus('log',status,0,undefined,undefined,randomUUID())).toBe(false);
    expect(await setUserMessageStatus('log',status,0)).toBe(false);
    expect(lookup.update).not.toHaveBeenCalled();
  });

  it('keeps the live checkpoint intact when pausing an unconfirmed operation',async()=>{
    const snapshot={respawnCount:0,revision:randomUUID(),inFlight:true,inFlightKind:'turn',turnId:randomUUID(),
      execution:{executionMode:'direct',callerSource:'interactive'},uncertainToolEffect:true};
    const details={status:'running',assistant_recovery:snapshot};
    const update=createChain({data:{id:'log'}});
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(createChain({data:{details}})).mockReturnValueOnce(update);
    expect(await setUserMessageStatus('log','paused',0,undefined,undefined,snapshot.turnId)).toBe(true);
    expect(update.update.mock.calls[0][0].details).toEqual({status:'paused',assistant_recovery:snapshot});
  });

  it.each([undefined, 0])('rejects late completion after a recovery pause (generation %s)', async generation => {
    const lookup = createChain({ data: { details: { status: 'paused', recovery_pause_reason: 'session_required',
      assistant_recovery: { respawnCount: 0 } } }, error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValue(lookup);
    expect(await setUserMessageStatus('user-log', 'completed', generation)).toBe(false);
    expect(lookup.update).not.toHaveBeenCalled();
  });

  it.each(['completed', 'paused', 'failed'] as const)('rejects a late %s from the previous generation', async status => {
    const lookup = createChain({ data: { details: { status: 'running', assistant_recovery: { respawnCount: 1, revision: 'current' } } }, error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValue(lookup);
    expect(await setUserMessageStatus('user-log', status, 0)).toBe(false);
    expect(lookup.update).not.toHaveBeenCalled();
  });

  it('does not mark the instance failed when a newer continuation owns the turn', async () => {
    const lookup = createChain({ data: { details: { status: 'running', assistant_recovery: { respawnCount: 1 } } }, error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValue(lookup);
    await markRemoteInstanceError({ instanceId: 'instance', siteId: 'site', errorMessage: 'late error',
      userMessageLogId: 'user-log', expectedGeneration: 0 });
    expect(lookup.update).not.toHaveBeenCalled();
    expect(lookup.insert).not.toHaveBeenCalled();
  });

  it('lets the same failed generation retry incomplete error reporting', async () => {
    const details = { status: 'failed', assistant_recovery: { respawnCount: 0, revision: 'same-generation' } };
    const lookup = createChain({ data: { details }, error: null });
    const instance = createChain({ error: { message: 'temporary write failure' } });
    const logged = createChain({ error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(lookup).mockReturnValueOnce(lookup).mockReturnValueOnce(instance).mockReturnValueOnce(logged);
    const params = { instanceId: 'instance', siteId: 'site', errorMessage: 'provider failed',
      userMessageLogId: 'user-log', expectedGeneration: 0 };
    await expect(markRemoteInstanceError(params)).rejects.toThrow('Failed to mark robot');
    const saved = createChain({ error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(lookup).mockReturnValueOnce(lookup).mockReturnValueOnce(saved).mockReturnValueOnce(logged);
    await markRemoteInstanceError(params);
    expect(saved.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
    expect(lookup.update).not.toHaveBeenCalled();
  });

  it('binds the retry fingerprint to a protected failed turn in the same fenced update', async () => {
    const revision=randomUUID(), fingerprint=randomBytes(32).toString('hex');
    const details={status:'running',lead_bulk_user_session:true,assistant_recovery:{respawnCount:0,revision}};
    const update=createChain({data:{id:'log'}});
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(createChain({data:{details}})).mockReturnValueOnce(update);
    expect(await setUserMessageStatus('log','failed',0,undefined,fingerprint)).toBe(true);
    expect(update.update.mock.calls[0][0].details).toEqual({...details,status:'failed',tool_retry_fingerprint:fingerprint});
    expect(update.eq).toHaveBeenCalledWith('details->assistant_recovery->>revision',revision);
  });

  it('saves the waiting plan inside the protected checkpoint in the same fenced completion', async () => {
    const plan = randomUUID(), revision = randomUUID();
    const recovery = { respawnCount: 0, revision, inFlightKind: 'plan', execution: { executionMode: 'harness' } };
    const lookup = createChain({ data: { details: { status: 'running', assistant_recovery: recovery } } });
    const update = createChain({data: {id:'log'}});
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(lookup).mockReturnValueOnce(update);
    expect(await setUserMessageStatus('log','completed',0,plan)).toBe(true);
    const details = update.update.mock.calls[0][0].details;
    expect(details).toMatchObject({status:'completed', assistant_recovery:{...recovery, revision:expect.any(String), waitingPlanId:plan}});
    expect(details.assistant_recovery.revision).not.toBe(revision);
    expect(update.eq).toHaveBeenCalledWith('details->assistant_recovery->>revision',revision);
  });

  it('preserves request correlation when completing a persisted user turn', async () => {
    const lookup = createChain({ data: { details: { request_id: 'request-1', status: 'running' } }, error: null });
    const update = createChain({ error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(lookup).mockReturnValueOnce(update);
    await setUserMessageStatus('user-log', 'completed');
    expect(update.update).toHaveBeenCalledWith({ details: { request_id: 'request-1', status: 'completed' } });
    expect(lookup.eq).toHaveBeenCalledWith('log_type', 'user_action');
  });

  it.each([
    ['cancelled', 'completed'], ['cancelled', 'failed'], ['cancelled', 'paused'],
    ['stopped', 'completed'], ['stopped', 'failed'], ['stopped', 'paused'],
  ] as const)('does not turn a %s message into %s', async (status, nextStatus) => {
    const lookup = createChain({ data: { details: { status } }, error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValue(lookup);
    await setUserMessageStatus('user-log', nextStatus);
    expect(lookup.update).not.toHaveBeenCalled();
  });

  it('does not silently accept a failed status checkpoint', async () => {
    const lookup = createChain({ data: { details: {} }, error: null });
    const update = createChain({ error: { message: 'database unavailable' } });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(lookup).mockReturnValueOnce(update);
    await expect(setUserMessageStatus('user-log', 'completed')).rejects.toThrow('Failed to save');
  });

  it('uses status and revision guards to preserve a concurrent cancellation or checkpoint', async () => {
    const details = { status: 'running', assistant_recovery: { revision: 'original-revision', messages: [] } };
    const lookup = createChain({ data: { details }, error: null });
    const update = createChain({ data: null, error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(lookup).mockReturnValueOnce(update);
    await expect(setUserMessageStatus('user-log', 'completed')).rejects.toThrow('Failed to save');
    expect(update.eq).toHaveBeenCalledWith('details->>status', 'running');
    expect(update.eq).toHaveBeenCalledWith('details->assistant_recovery->>revision', 'original-revision');
  });

  it('marks the current turn failed even when the instance update is rejected', async () => {
    const instance = createChain({ error: { message: 'cannot update instance' } });
    const errorLog = createChain({ error: null });
    const userLog = createChain({ data: { details: { request_id: 'request-1', status: 'running' } }, error: null });
    const userUpdate = createChain({ error: null });
    (supabaseAdmin.from as jest.Mock).mockReturnValueOnce(userLog).mockReturnValueOnce(instance).mockReturnValueOnce(errorLog)
      .mockReturnValueOnce(userLog).mockReturnValueOnce(userUpdate);
    await expect(markRemoteInstanceError({ instanceId: 'instance', siteId: 'site',
      errorMessage: 'failed', userMessageLogId: 'user-log' })).rejects.toThrow('Failed to mark robot');
    expect(userUpdate.update).toHaveBeenCalledWith({ details: { request_id: 'request-1', status: 'failed' } });
    expect(errorLog.insert).toHaveBeenCalled();
  });
});
