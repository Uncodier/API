import { ingressFixture } from './ingress-fixture';
import { describe, expect, it, jest } from '@jest/globals';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import { gearProviderActionId } from '../provider-action-id';

type AsyncMock = (...args: any[]) => Promise<any>;

function setup(afterWrite?: (patch: any) => void) {
  const insertUserActionLog = jest.fn<AsyncMock>()
    .mockImplementation(async p => ({ id: p.actionId }));
  const resetRequirementOnUserAction = jest.fn<AsyncMock>();
  const start = jest.fn<AsyncMock>().mockResolvedValue({ runId: 'offline-run' });
  const runGearEmailWorkflow = jest.fn();
  const rows: Record<string, unknown> = {
    profiles: [{ id: 'user' }],
    remote_sessions: { user_id: 'user', site_id: 'site', instance_id: 'instance' },
    remote_instances: { status: 'running' },
  };
  const supabaseAdmin = {
    from: (table: string) => {
      if (!Object.hasOwn(rows, table)) throw new Error(`Unexpected table: ${table}`);
      const query: any = {};
      for (const method of ['select', 'eq', 'single', 'maybeSingle']) query[method] = () => query;
      query.then = (resolve: any, reject: any) => Promise.resolve({ data: rows[table], error: null }).then(resolve, reject);
      return query;
    },
  };
  const admitAssistantRouting = jest.fn<AsyncMock>().mockResolvedValue({ payer: 'platform' });
  const handler = loadRuntimeModule<typeof import('../../../email/handler')>(
    'src/app/api/agents/gear/email/handler.ts', {
      ...ingressFixture(supabaseAdmin, insertUserActionLog, {}, afterWrite),
      '../whatsapp/webhook/provider-action-id': { gearProviderActionId },
      '@/lib/database/supabase-client': { supabaseAdmin },
      '@/lib/services/channels/agent-project-access': {
        getAvailableAgentProjects: async () => [{ id: 'site' }],
        resolveAgentProjectSession: () => ({ siteId: (rows.remote_sessions as any).site_id, instanceId: (rows.remote_sessions as any).instance_id }),
      },
      '@/lib/services/channels/agent-project-session': { agentProjectSessionKey: (email: string) => email },
      '@/app/api/robots/instance/assistant/execution-routing': { admitAssistantRouting },
      '@/app/api/robots/instance/assistant/user-message-log': { insertUserActionLog },
      '@/lib/services/requirement-cron-reset': { resetRequirementOnUserAction },
      'workflow/api': { start },
      './workflow': { runGearEmailWorkflow, runUnregisteredGearEmailWorkflow: jest.fn() },
    },
  );
  return { ...handler, admitAssistantRouting, insertUserActionLog, resetRequirementOnUserAction, start, runGearEmailWorkflow, rows };
}

describe('Gear email independent admission handoff', () => {
  it('can release its own lost fence acknowledgement only before invoking start', async () => {
    let loseAck = true;
    const h = setup(patch => {
      if (loseAck && patch.phase === 'dispatching') { loseAck = false; throw Error('lost pre-start ack'); }
    });
    const post = () => h.handleGearEmailWebhook({ message_id: 'opaque-id', body: 'Request' }, 'user@example.invalid');
    await expect(post()).rejects.toThrow('lost pre-start ack');
    expect(h.start).not.toHaveBeenCalled();
    expect(h.insertUserActionLog).toHaveBeenCalledTimes(1);
    await post();
    expect(h.insertUserActionLog).toHaveBeenCalledTimes(1);
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.start.mock.calls[0][1][0].userMessageLogId).toBe(gearProviderActionId('email', 'opaque-id'));
  });

  it('serializes competing preflight and retries the original event after routing fails', async () => {
    const h = setup();
    let entered!: () => void, release!: () => void;
    const inside = new Promise<void>(r => { entered = r; });
    const wait = new Promise<void>(r => { release = r; });
    h.admitAssistantRouting.mockImplementationOnce(async () => { entered(); await wait; throw Error('routing unavailable'); });
    const message = { message_id: 'email-retry', body: 'Request' };
    const post = () => h.handleGearEmailWebhook(message, 'user@example.invalid');
    const first = post();
    await inside;
    await expect(post()).rejects.toMatchObject({ code: 'GEAR_BUSY' });
    expect(h.admitAssistantRouting).toHaveBeenCalledTimes(1);
    release();
    await expect(first).rejects.toThrow('routing unavailable');
    expect(h.insertUserActionLog).not.toHaveBeenCalled();
    await post();
    await post(); // A confirmed start is an acknowledged duplicate, not another preflight.
    expect(h.admitAssistantRouting).toHaveBeenCalledTimes(2);
    expect(h.insertUserActionLog).toHaveBeenCalledTimes(1);
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.start.mock.calls[0][1][0].userMessageLogId).toBe(gearProviderActionId('email', message.message_id));
  });

  it('does not restart an ambiguous start when the same email retries in another session', async () => {
    const h = setup();
    const reserved = new Set<string>();
    h.insertUserActionLog.mockReset().mockImplementation(async params => {
      if (reserved.has(params.actionId)) throw Object.assign(new Error('User action already reserved'), { code: '23505' });
      reserved.add(params.actionId);
      return { id: params.actionId };
    });
    h.start.mockRejectedValue(new Error('Start acknowledgement unavailable'));
    const message = { message_id: '<opaque-message@example.invalid>', body: 'Request' };
    await expect(h.handleGearEmailWebhook(message, 'user@example.invalid')).rejects.toThrow('Start acknowledgement unavailable');
    h.rows.remote_sessions = { user_id: 'user', site_id: 'other-site', instance_id: 'other-instance' };
    await expect(h.handleGearEmailWebhook(message, 'user@example.invalid')).rejects.toMatchObject({ code: 'GEAR_CONFLICT' });
    expect(h.insertUserActionLog.mock.calls.map(([params]) => params.actionId)).toEqual([
      gearProviderActionId('email', message.message_id),
    ]);
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null, '', '  ', 123, {}, 'invalid\nheader'])('rejects missing or malformed provider IDs: %s', async message_id => {
    const h = setup();
    await expect(h.handleGearEmailWebhook({ message_id, body: 'Request' }, 'user@example.invalid'))
      .rejects.toThrow('valid authenticated Gear provider message ID');
    expect(h.insertUserActionLog).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it('starts two messages on the same instance with distinct exact action identities and no requirement reset', async () => {
    const h = setup();
    await Promise.all(['first', 'second'].map(message_id =>
      h.handleGearEmailWebhook({ message_id, body: `Request ${message_id}` }, 'user@example.invalid')));
    expect(h.insertUserActionLog).toHaveBeenCalledTimes(2);
    expect(h.start).toHaveBeenCalledTimes(2);
    for (const [index, messageId] of ['first', 'second'].entries()) {
      expect(h.insertUserActionLog).toHaveBeenNthCalledWith(index + 1, expect.objectContaining({
        instanceId: 'instance', siteId: 'site', userId: 'user',
        actionId: gearProviderActionId('email', messageId),
        details: expect.objectContaining({ message_id: messageId, gear_independent_turn: true, status: 'running' }),
      }));
      expect(h.start).toHaveBeenCalledWith(h.runGearEmailWorkflow, [expect.objectContaining({
        instanceId: 'instance', siteId: 'site', userId: 'user', messageSid: messageId,
        userMessageLogId: gearProviderActionId('email', messageId), message: `Request ${messageId}`,
      })]);
    }
    expect(h.resetRequirementOnUserAction).not.toHaveBeenCalled();
  });

  it('does not start a workflow without its durable action', async () => {
    const h = setup();
    h.insertUserActionLog.mockReset().mockRejectedValue(new Error('Persistence unavailable'));
    await expect(h.handleGearEmailWebhook({ message_id: 'first', body: 'Request' }, 'user@example.invalid'))
      .rejects.toThrow('Persistence unavailable');
    expect(h.start).not.toHaveBeenCalled();
    expect(h.resetRequirementOnUserAction).not.toHaveBeenCalled();
  });
});