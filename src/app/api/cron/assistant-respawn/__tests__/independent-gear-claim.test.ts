import { afterEach, beforeAll, beforeEach, expect, it, jest } from '@jest/globals';
import { beginTestTurn, recoveryDatabase, execution, scope } from '@/lib/services/robot-instance/test-support/assistant-recovery-fixture';
import { projectRow } from '../test-support/project-row';

let database: ReturnType<typeof recoveryDatabase>;
let turn: typeof scope;
let scan = false;
let afterSelection: (() => Promise<void>) | undefined;
const start = jest.fn(async () => ({}));
jest.unstable_mockModule('workflow/api', () => ({ start }));
jest.unstable_mockModule('@/app/api/robots/instance/assistant/workflow', () => ({ runAssistantWorkflow: jest.fn() }));
jest.unstable_mockModule('@/app/api/agents/gear/continuation-workflow', () => ({ runGearContinuationWorkflow: jest.fn() }));
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({ supabaseAdmin: {
  from: (table: string) => {
    if (!scan) return { ...database.from(table), insert: async () => ({ error: null }) };
    scan = false;
    let columns = '';
    const q: Record<string, unknown> = {};
    q.select = (value: string) => { columns = value; return q; };
    for (const name of ['eq', 'gte', 'order', 'lt', 'lte', 'is', 'or']) q[name] = () => q;
    q.limit = async () => {
      const selected = projectRow(columns, database.action());
      await afterSelection?.();
      return { data: [selected], error: null };
    };
    return q;
  },
} }));
let recovery: typeof import('@/lib/services/robot-instance/assistant-recovery');
let recover: typeof import('../independent-gear').recoverIndependentGearActions;
beforeAll(async () => {
  recovery = await import('@/lib/services/robot-instance/assistant-recovery');
  ({ recoverIndependentGearActions: recover } = await import('../independent-gear'));
});
const now = Date.parse('2026-11-30T12:00:00Z');
const messages = [{ role: 'user', content: 'Create the requested report' }];
beforeEach(async () => {
  database = recoveryDatabase(); scan = false; afterSelection = undefined; start.mockClear();
  jest.useFakeTimers().setSystemTime(now - 20 * 60_000);
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network'));
  database.action().details.gear_independent_turn = true;
  await recovery.initializeAssistantRecovery(scope, { ...execution, agentType: 'gear', executionMode: 'direct' });
  turn = await beginTestTurn(recovery,database,messages);
  database.tables.instance_logs.push({ ...structuredClone(database.action()), id: 'sibling', created_at: new Date(now).toISOString() });
  jest.setSystemTime(now);
  scan = true;
});
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

it('cron claims its original Gear/direct conversation without any shared plan or sibling receipts', async () => {
  expect(await recover(now)).toEqual([{ instance_id: scope.instanceId, user_message_log_id: scope.userMessageLogId, status: 'respawned' }]);
  expect(start).toHaveBeenCalledTimes(1);
  expect(database.snapshot()).toMatchObject({ respawnCount: 1, messages,
    execution: { agentType: 'gear', executionMode: 'direct' } });
  expect(database.snapshot().conversationOnly).not.toBe(true);
  expect(database.tables.instance_plans).toEqual([]);
  expect(database.tables.instance_logs[1].details.assistant_recovery.respawnCount).toBe(0);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('cannot claim a newer fresh checkpoint saved between scan and claim, even after its turn ended', async () => {
  const observed = database.snapshot().revision;
  afterSelection = async () => { expect(await recovery.checkpointAssistantRecovery(turn, { messages })).toBe('saved'); };
  expect(await recover(now)).toEqual([{ instance_id: scope.instanceId, user_message_log_id: scope.userMessageLogId,
    status: 'skipped_unsafe_checkpoint' }]);
  expect(database.snapshot().revision).not.toBe(observed);
  expect(database.snapshot()).toMatchObject({ inFlight: false, lastActivityAt: new Date(now).toISOString(), respawnCount: 0 });
  expect(start).not.toHaveBeenCalled();
});

it('leaves observation freshness to the claim even when the projected heartbeat looks stale', async () => {
  database.snapshot().toolObservations = [{ name: 'lookup', args: '{}', outcome: 'returned', result: '{}',
    observedAt: new Date(now - 60_000).toISOString() }];
  expect(await recover(now)).toMatchObject([{ status: 'skipped_unsafe_checkpoint' }]);
  expect(database.snapshot().respawnCount).toBe(0);
  expect(start).not.toHaveBeenCalled();
});
