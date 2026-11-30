import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { recoveryDatabase, scope } from '@/lib/services/robot-instance/test-support/assistant-recovery-fixture';

let db: ReturnType<typeof recoveryDatabase>;
const provider = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: (table: string) => db.from(table) } }));
jest.unstable_mockModule('@/lib/services/email/AgentMailSendService', () => ({ AgentMailSendService: { sendViaAgentMail: provider } }));
jest.unstable_mockModule('../../whatsapp/tools', () => ({ createAccountTool: jest.fn(), verifyAccountTool: jest.fn() }));
jest.unstable_mockModule('@/app/api/agents/tools/instance_project/assistantProtocol', () => ({ instanceProjectTool: jest.fn() }));
jest.unstable_mockModule('@/lib/custom-automation/ai-agent-executor', () => ({ AIAgentExecutor: class {} }));
let send: typeof import('../steps').sendEmailResponse;
let sendError: typeof import('../steps').sendEmailError;
beforeAll(async () => { ({ sendEmailResponse: send, sendEmailError: sendError } = await import('../steps')); });
beforeEach(() => {
  jest.resetAllMocks(); db = recoveryDatabase();
  db.action().details = { status: 'completed', gear_independent_turn: true,
    assistant_recovery: { respawnCount: 0, execution: { agentType: 'gear', executionMode: 'direct' } } };
  provider.mockResolvedValue({ success: true });
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
  for (const method of ['log', 'warn', 'error'] as const) jest.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });
const deliver = (owner = scope) => send('user@example.test', 'Done', scope.siteId, owner);

describe('email exact-action send guard', () => {
  it('delivers an older independent action but preserves newest-only legacy behavior', async () => {
    db.tables.instance_logs.push({ ...db.action(), id: 'newer', created_at: '2026-09-30T12:00:10Z', details: { status: 'running' } });
    expect(await deliver()).toBe(true);
    delete db.action().details.gear_independent_turn;
    expect(await deliver()).toBe(false);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each(['paused', 'failed', 'cancelled', 'stopped'])('blocks %s independent actions', async status => {
    db.action().details.status = status;
    expect(await deliver()).toBe(false);
    expect(provider).not.toHaveBeenCalled();
  });

  it('does not let a raw marker opt a different host out of latest-action supersession', async () => {
    db.tables.instance_logs.push({ ...db.action(), id: 'newer', created_at: '2026-09-30T12:00:10Z' });
    db.action().details.assistant_recovery.execution.agentType = 'assistant';
    expect(await deliver()).toBe(false);
    delete db.action().details.assistant_recovery;
    expect(await deliver()).toBe(false);
    expect(provider).not.toHaveBeenCalled();
  });

  it.each([
    { site_id: 'foreign' }, { user_id: 'foreign' }, { instance_id: 'foreign' },
    { trusted_user_action: false }, { log_type: 'assistant_message' }, { id: 'foreign' },
  ])('rejects foreign or untrusted actions %j', async patch => {
    Object.assign(db.action(), patch);
    expect(await deliver()).toBe(false);
    expect(provider).not.toHaveBeenCalled();
  });

  it('requires the exact claimed generation and a consumed lease', async () => {
    db.action().details.assistant_recovery = { respawnCount: 1, lease_token: 'unconsumed' };
    expect(await deliver({ ...scope, generation: 1 })).toBe(false);
    delete db.action().details.assistant_recovery.lease_token;
    expect(await deliver()).toBe(false);
    expect(await deliver({ ...scope, generation: 1 })).toBe(true);
    delete db.action().details.assistant_recovery;
    expect(await deliver({ ...scope, generation: 1 })).toBe(false);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('fails closed on missing rows, malformed scopes and unavailable reads', async () => {
    expect(await deliver({ ...scope, userMessageLogId: '' })).toBe(false);
    expect(await deliver({ ...scope, siteId: 'foreign' })).toBe(false);
    expect(await deliver({ ...scope, generation: -1 })).toBe(false);
    db.error = { message: 'Unavailable' };
    expect(await deliver()).toBe(false);
    db.error = undefined;
    db.tables.instance_logs = [];
    expect(await deliver()).toBe(false);
    expect(provider).not.toHaveBeenCalled();
  });

  it.each(['reject', 'ambiguous'])('does not retry provider %s outcomes', async outcome => {
    if (outcome === 'reject') provider.mockResolvedValue({ success: false });
    else provider.mockRejectedValue(new Error('Acceptance unknown'));
    expect(await deliver()).toBe(false);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(send.maxRetries).toBe(0);
    expect(sendError.maxRetries).toBe(0);
  });

  it('retains omitted-scope lobby compatibility', async () => {
    expect(await send('user@example.test', 'Lobby reply', scope.siteId)).toBe(true);
    expect(db.queries).toHaveLength(0);
  });
});