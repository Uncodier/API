import {
  evaluateInstanceStall,
  isIncompleteTurn,
  LOOKBACK_MS,
  MAX_RESPAWNS,
  RESPAWN_COOLDOWN_MS,
  SILENT_CONTINUE_PROMPT,
  spawnSilentContinueWorkflow,
  STALL_MS,
  type StallLogRow,
} from '../assistant-respawn';
import { start } from 'workflow/api';
import { runAssistantWorkflow } from '@/app/api/robots/instance/assistant/workflow';
import { claimAssistantRecovery } from '../assistant-recovery';
import { runGearContinuationWorkflow } from '@/app/api/agents/gear/continuation-workflow';

jest.mock('@/app/api/agents/gear/continuation-workflow', () => ({ runGearContinuationWorkflow: jest.fn() }));

jest.mock('../assistant-recovery', () => ({ claimAssistantRecovery: jest.fn() }));

jest.mock('@/lib/database/supabase-client', () => ({
  supabaseAdmin: {
    from: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    gte: jest.fn().mockReturnThis(),
    contains: jest.fn().mockReturnThis(),
    insert: jest.fn().mockReturnThis(),
  },
}));

jest.mock('workflow/api', () => ({
  start: jest.fn(),
}));

jest.mock('@/app/api/robots/instance/assistant/workflow', () => ({
  runAssistantWorkflow: jest.fn(),
}));

function minutesAgo(mins: number, nowMs: number) {
  return new Date(nowMs - mins * 60 * 1000).toISOString();
}

function log(partial: Partial<StallLogRow> & Pick<StallLogRow, 'log_type'>): StallLogRow {
  return {
    created_at: new Date().toISOString(),
    message: '',
    details: null,
    ...partial,
  };
}

describe('Assistant Respawn', () => {
  const nowMs = Date.parse('2026-08-28T18:00:00.000Z');

  describe('isIncompleteTurn', () => {
    it('returns true if !isDone', () => {
      expect(isIncompleteTurn({ isDone: false, text: 'some text' })).toBe(true);
    });

    it('returns true if text is empty', () => {
      expect(isIncompleteTurn({ isDone: true, text: '' })).toBe(true);
      expect(isIncompleteTurn({ isDone: true, text: '   ' })).toBe(true);
      expect(isIncompleteTurn({ isDone: true, text: null })).toBe(true);
      expect(isIncompleteTurn({ isDone: true })).toBe(true);
    });

    it('returns false if isDone and text is present', () => {
      expect(isIncompleteTurn({ isDone: true, text: 'I completed the task.' })).toBe(false);
    });
  });

  describe('evaluateInstanceStall', () => {
    it('respawns when last tool_call is older than 3 minutes', () => {
      const decision = evaluateInstanceStall({
        nowMs,
        recentRespawnCount: 0,
        logs: [log({ log_type: 'tool_call', created_at: minutesAgo(4, nowMs) })],
      });
      expect(decision).toBe('respawn');
    });

    it('skips when last tool_call is only 30s old', () => {
      const decision = evaluateInstanceStall({
        nowMs,
        recentRespawnCount: 0,
        logs: [log({ log_type: 'tool_call', created_at: minutesAgo(0.5, nowMs) })],
      });
      expect(decision).toBe('healthy_or_fresh');
    });

    it('skips when user_action is the latest interaction', () => {
      const decision = evaluateInstanceStall({
        nowMs,
        recentRespawnCount: 0,
        logs: [
          log({ log_type: 'user_action', message: 'continua', created_at: minutesAgo(1, nowMs) }),
          log({ log_type: 'tool_call', created_at: minutesAgo(5, nowMs) }),
        ],
      });
      expect(decision).toBe('has_user_action');
    });

    it('skips when max respawns already happened', () => {
      const decision = evaluateInstanceStall({
        nowMs,
        recentRespawnCount: MAX_RESPAWNS,
        logs: [log({ log_type: 'thinking', created_at: minutesAgo(4, nowMs) })],
      });
      expect(decision).toBe('max_respawns_reached');
    });

    it('skips when last respawn is inside the 2 minute cooldown', () => {
      const decision = evaluateInstanceStall({
        nowMs,
        recentRespawnCount: 1,
        logs: [
          log({
            log_type: 'infrastructure',
            created_at: minutesAgo(1, nowMs),
            details: { source: 'assistant_respawn' },
          }),
          log({ log_type: 'tool_call', created_at: minutesAgo(5, nowMs) }),
        ],
      });
      expect(decision).toBe('in_cooldown');
    });

    it('respawns empty agent_action older than stall window', () => {
      const decision = evaluateInstanceStall({
        nowMs,
        recentRespawnCount: 0,
        logs: [log({ log_type: 'agent_action', message: '   ', created_at: minutesAgo(4, nowMs) })],
      });
      expect(decision).toBe('respawn');
    });
  });

  describe('Constants', () => {
    it('uses the planned windows', () => {
      expect(STALL_MS).toBe(3 * 60 * 1000);
      expect(LOOKBACK_MS).toBe(30 * 60 * 1000);
      expect(RESPAWN_COOLDOWN_MS).toBe(2 * 60 * 1000);
      expect(MAX_RESPAWNS).toBe(5);
    });
  });

  it('passes silentContinue in the workflow options slot', async () => {
    jest.clearAllMocks();
    (claimAssistantRecovery as jest.Mock).mockResolvedValue({ resumeToken: 'resume-token', snapshot: {
      respawnCount: 1, execution: { customTools: [], useSdkTools: false, instanceNodeId: 'original-node', executionMode: 'direct',
        contextString: '{"publish_destinations":["tiktok"]}',
        toolOverrides: { publish: { social_accounts: ['tt-only'], media_urls: ['https://example.com/original.mp4'] } } },
    } });
    await spawnSilentContinueWorkflow({
      instanceId: 'instance-1',
      siteId: 'site-1',
      userId: 'user-1',
      userMessageLogId: 'user-log',
    });

    const mockedStart = start as jest.MockedFunction<typeof start>;
    expect(mockedStart).toHaveBeenCalledTimes(1);
    const args = (mockedStart.mock.calls[0] as unknown as [unknown, unknown[]])[1];
    expect(args[1]).toBe(SILENT_CONTINUE_PROMPT);
    expect(args[9]).toBe('original-node');
    expect(args[11]).toBe('{"publish_destinations":["tiktok"]}');
    expect(args[12]).toEqual({ publish: { social_accounts: ['tt-only'], media_urls: ['https://example.com/original.mp4'] } });
    expect(args[13]).toMatchObject({ silentContinue: true, userMessageLogId: 'user-log', resumeToken: 'resume-token' });
    expect(args[13]).toMatchObject({ executionMode: 'direct' });
    expect(mockedStart.mock.calls[0][0]).toBe(runAssistantWorkflow);
  });

  it.each(['+15555550123', 'member@example.test'])('retains channel delivery for Gear continuation to %s', async userPhone => {
    jest.clearAllMocks();
    (claimAssistantRecovery as jest.Mock).mockResolvedValue({ resumeToken: 'claimed-token', snapshot: {
      respawnCount: 2, execution: { agentType: 'gear', customTools: [], useSdkTools: false,
        userPhone, executionMode: 'direct', executionRouting: { payer: 'platform', siteId: 'site-1' } },
    } });
    await spawnSilentContinueWorkflow({ instanceId: 'instance-1', siteId: 'site-1',
      userId: 'user-1', userMessageLogId: 'original-action' });
    expect(start).toHaveBeenCalledTimes(1);
    const [workflow, [args, generation]] = (start as jest.Mock).mock.calls[0];
    expect(workflow).toBe(runGearContinuationWorkflow);
    expect(generation).toBe(2);
    expect(args[7]).toBe('gear');
    expect(args[8]).toBe(userPhone);
    expect(args[13]).toMatchObject({ silentContinue: true, userMessageLogId: 'original-action',
      resumeToken: 'claimed-token', executionMode: 'direct' });
  });
});
