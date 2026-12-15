import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { projectRow } from '../test-support/project-row';

const from = jest.fn();
const spawn = jest.fn<(...args: unknown[]) => Promise<boolean>>();
const rpc = jest.fn<(...args: unknown[]) => Promise<{data:string; error:null}>>();
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from, rpc } }));
jest.unstable_mockModule('@/lib/services/robot-instance/assistant-respawn', () => ({ spawnSilentContinueWorkflow: spawn }));
let recover: typeof import('../independent-gear').recoverIndependentGearActions;
beforeAll(async () => { ({ recoverIndependentGearActions: recover } = await import('../independent-gear')); });
const now = Date.parse('2026-11-30T12:00:00Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
function action(id: string, minutes = 20) {
  return { id, instance_id: 'shared-instance', site_id: 'site', user_id: 'user',
    trusted_user_action: true, log_type: 'user_action', details: { status: 'running', gear_independent_turn: true,
      assistant_recovery: { execution: { agentType: 'gear', executionMode: 'direct' },
        revision: `revision-${id}`, inFlight: true, lastActivityAt: ago(minutes), respawnCount: 0, toolObservations: [] as { observedAt: string }[] } } };
}
function query(rows: ReturnType<typeof action>[], error: unknown = null) {
  let columns = '';
  const q = { select: jest.fn((value: string) => { columns = value; return q; }), eq: jest.fn().mockReturnThis(),
    lt: jest.fn().mockReturnThis(), lte: jest.fn().mockReturnThis(),
    is: jest.fn().mockReturnThis(), or: jest.fn().mockReturnThis(),
    gte: jest.fn().mockReturnThis(), order: jest.fn().mockReturnThis(), limit: jest.fn(async (_limit: number) => ({ data: rows.map(row => projectRow(columns, row)), error })) };
  from.mockReturnValue(q);
  return q;
}
beforeEach(() => { jest.resetAllMocks(); spawn.mockResolvedValue(true); });

describe('independent Gear cron candidates', () => {
  it('recovers two same-instance actions independently without instance-tail liveness or retry counts', async () => {
    const q = query([action('older'), action('newer')]);
    expect(await recover(now)).toEqual([
      { instance_id: 'shared-instance', user_message_log_id: 'older', status: 'respawned' },
      { instance_id: 'shared-instance', user_message_log_id: 'newer', status: 'respawned' },
    ]);
    expect(from).toHaveBeenCalledTimes(1);
    expect(q.select).toHaveBeenCalledWith('id,instance_id,site_id,user_id,revision:details->assistant_recovery->>revision,settled:details->assistant_recovery->>settledRecovery,pending:details->assistant_recovery->settledTurnPending,in_flight:details->assistant_recovery->inFlight');
    expect(q.limit).toHaveBeenCalledWith(100);
    expect(q.or).toHaveBeenCalledWith('details->assistant_recovery->respawnCount.lt.5,details->assistant_recovery->>settledRecovery.eq.evidence_only,details->assistant_recovery->>settledTurnPending.eq.true,and(details->assistant_recovery->>settledRecovery.eq.context,details->assistant_recovery->>inFlightKind.eq.turn)');
    expect(q.lte).toHaveBeenCalledWith('details->assistant_recovery->>lastActivityAt', ago(15));
    expect(q.is).toHaveBeenCalledWith('details->assistant_recovery->>lease_token', null);
    expect(q.or).toHaveBeenCalledWith(`created_at.gte.${ago(24 * 60)},details->assistant_recovery->>retryNotBefore.gte.${ago(24 * 60)},details->assistant_recovery->>lastActivityAt.gte.${ago(24 * 60)}`);
    expect(q.or).toHaveBeenCalledWith(`details->assistant_recovery->>retryNotBefore.is.null,details->assistant_recovery->>retryNotBefore.lte.${ago(15)}`);
    expect(q.order.mock.calls).toEqual([['created_at', { ascending: true }], ['id', { ascending: true }]]);
    for (const pair of [['trusted_user_action', true], ['details->>status', 'running'], ['details->gear_independent_turn', true], ['log_type', 'user_action'],
      ['details->assistant_recovery->execution->>agentType', 'gear'],
      ['details->assistant_recovery->execution->>executionMode', 'direct']]) expect(q.eq).toHaveBeenCalledWith(...pair);
    expect(spawn).toHaveBeenNthCalledWith(1, { instanceId: 'shared-instance', siteId: 'site', userId: 'user',
      userMessageLogId: 'older' }, { allowStaleInFlight: true, expectedRevision: 'revision-older' });
  });

  it('filters more than 100 known ineligible older rows before limiting candidates', async () => {
    type Row = ReturnType<typeof action>;
    const rows: Row[] = Array.from({ length: 120 }, (_, index) => {
      const row = action(`older-${index}`, 60);
      if (index % 3 === 0) row.details.assistant_recovery.respawnCount = 5;
      else if (index % 3 === 1) Object.assign(row.details.assistant_recovery, { lease_token: 'owned' });
      else row.details.assistant_recovery.lastActivityAt = ago(1);
      return row;
    });
    rows.push(action('eligible'));
    const read = (row: Row, column: string): unknown => column.split(/->>?/)
      .reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], row);
    const filters: Array<(row: Row) => boolean> = [];
    const q = query([]);
    q.or.mockImplementation((expression: unknown) => {
      if (String(expression).includes('respawnCount.lt.5')) filters.push(row => Number(read(row, 'details->assistant_recovery->respawnCount')) < 5);
      return q;
    });
    q.lte.mockImplementation((column: unknown, value: unknown) => {
      filters.push(row => Date.parse(String(read(row, String(column)))) <= Date.parse(String(value))); return q;
    });
    q.is.mockImplementation((column: unknown) => {
      filters.push(row => read(row, String(column)) == null); return q;
    });
    q.limit.mockImplementation(async (limit?: unknown) => ({
      data: rows.filter(row => filters.every(filter => filter(row))).slice(0, Number(limit))
        .map(row => projectRow(q.select.mock.calls[0][0], row)), error: null,
    }));
    expect((await recover(now)).map(row => row.user_message_log_id)).toEqual(['eligible']);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('pauses only the stranded handoff or spent report instead of spawning another workflow', async () => {
    const states = [{inFlight:false,settledRecovery:'context',settledTurnPending:true},
      {inFlight:true,settledRecovery:'evidence_only'}, {inFlight:false,settledRecovery:'context'}];
    const actions = states.map((state,i) => {
      const row = action(`state-${i}`); Object.assign(row.details.assistant_recovery,state); return row;
    });
    rpc.mockResolvedValue({data:'paused_execution_interrupted',error:null}); query(actions);
    expect((await recover(now)).map(row => row.status)).toEqual(['paused_execution_interrupted','paused_execution_interrupted','respawned']);
    expect(rpc.mock.calls).toEqual(actions.slice(0,2).map(row => ['pause_stalled_assistant_turn',{
      p_instance:row.instance_id,p_site:row.site_id,p_user:row.user_id,p_action:row.id,p_revision:row.details.assistant_recovery.revision,
    }]));
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('never attempts an unpinned or actorless claim', async () => {
    const missing = action('missing'); Object.assign(missing.details.assistant_recovery, { revision: null });
    const actorless = action('actorless'); actorless.user_id = '';
    query([missing, actorless]);
    expect((await recover(now)).map(row => row.status)).toEqual(['skipped_unsafe_checkpoint']);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('continues bounded enumeration after a claim denial or failure without retrying it', async () => {
    query([action('denied'), action('failed'), action('valid')]);
    spawn.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('unavailable'));
    expect((await recover(now)).map(row => row.status)).toEqual(['skipped_unsafe_checkpoint', 'recovery_check_failed', 'respawned']);
    expect(spawn).toHaveBeenCalledTimes(3);
  });

  it('does not recover after lookup failure', async () => {
    query([action('stale')], { message: 'unavailable' });
    await expect(recover(now)).rejects.toThrow('lookup failed'); expect(spawn).not.toHaveBeenCalled();
  });
});