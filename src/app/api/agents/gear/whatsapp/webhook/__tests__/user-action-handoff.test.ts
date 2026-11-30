import { ingressFixture } from './ingress-fixture';
import { describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import { gearProviderActionId } from '../provider-action-id';

type AsyncMock = (...args: any[]) => Promise<any>;

function setup() {
  const actionId = gearProviderActionId('whatsapp', 'message-1');
  const claim = { eventId: 'message-1', token: randomUUID() };
  const authenticateGearWebhook = jest.fn<AsyncMock>().mockResolvedValue({
    ok: true,
    claim,
    webhookData: {
      From: 'whatsapp:+15555550100', To: 'whatsapp:+15555550101',
      MessageSid: 'message-1', Body: 'Consulta el estado', NumMedia: '0',
    },
  });
  const finishGearWebhookClaim = jest.fn<AsyncMock>().mockResolvedValue(undefined);
  const insertUserActionLog = jest.fn<AsyncMock>().mockResolvedValue({ id: actionId });
  const resetRequirementOnUserAction = jest.fn<AsyncMock>().mockResolvedValue(undefined);
  const start = jest.fn<AsyncMock>().mockResolvedValue({ runId: 'run-1' });
  const runGearAgentWorkflow = jest.fn();
  const resolveWhatsAppReplyContext = jest.fn<AsyncMock>().mockResolvedValue('');
  const finalizeWhatsAppAction = jest.fn<AsyncMock>().mockResolvedValue(true);
  const isCurrentWhatsAppAction = jest.fn<AsyncMock>().mockResolvedValue(true);
  const results: Record<string, unknown> = {
    sites: [{ id: 'site-1', name: 'Test site' }],
    site_members: [],
    remote_sessions: { user_id: 'user-1', site_id: 'site-1', instance_id: 'instance-1' },
    remote_instances: { status: 'running' },
  };
  const supabaseAdmin = {
    rpc: jest.fn<AsyncMock>().mockResolvedValue({ data: [{ id: 'user-1' }], error: null }),
    from: jest.fn((table: string) => {
      if (!Object.hasOwn(results, table)) throw new Error(`Unexpected table: ${table}`);
      const query: any = {};
      for (const method of ['select', 'eq', 'single', 'maybeSingle']) {
        query[method] = () => query;
      }
      query.then = (resolve: any, reject: any) => Promise.resolve({ data: results[table], error: null }).then(resolve, reject);
      return query;
    }),
  };
  const prepare = jest.fn<AsyncMock>().mockResolvedValue({ message: 'prepared image', media: { status: 'ready', items: [] } });
  const routing = jest.fn<AsyncMock>().mockResolvedValue({ payer: 'platform', siteId: 'site-1' });
  const route = loadRuntimeModule<typeof import('../route')>(
    'src/app/api/agents/gear/whatsapp/webhook/route.ts', {
      ...ingressFixture(supabaseAdmin, insertUserActionLog),
      './provider-action-id': { gearProviderActionId },
      'next/server': { NextResponse },
      '@/app/api/robots/instance/assistant/execution-routing': { admitAssistantRouting: routing },
      '@/lib/database/supabase-client': { supabaseAdmin },
      '@/lib/services/channels/agent-project-access': {
        getAvailableAgentProjects: async () => [{ id: 'site-1', name: 'Test site' }],
        resolveAgentProjectSession: (_user: string, _sites: any[], session: any) => ({ siteId: session.site_id, instanceId: session.instance_id }),
      },
      'workflow/api': { start },
      '../workflow': { runGearAgentWorkflow, runUnregisteredGearAgentWorkflow: jest.fn() },
      '@/lib/services/requirement-cron-reset': { resetRequirementOnUserAction },
      '@/app/api/robots/instance/assistant/user-message-log': { insertUserActionLog },
      '@/lib/utils/phone-normalizer': {
        normalizePhoneForStorage: (phone: string) => phone,
        normalizePhoneForSearch: (phone: string) => [phone],
      },
      '@/lib/services/twilio/TwilioMediaTaskService': {},
      '@/lib/services/twilio/fetchTwilioMedia': {},
      '@/lib/services/ai/transcribeAudio': {},
      './twilio-webhook-auth': { authenticateGearWebhook, finishGearWebhookClaim },
      './reply-context': { resolveWhatsAppReplyContext },
      './inbound-action': {
        finalizeWhatsAppAction, isCurrentWhatsAppAction,
        unresolvedWhatsAppMediaContext: jest.fn<AsyncMock>().mockResolvedValue(''),
      },
      './inbound-media': { pendingWhatsAppMessage: () => 'pending image', pendingWhatsAppMedia: () => ({ status: 'pending' }),
        prepareRegisteredWhatsAppMedia: prepare, unavailableWhatsAppMedia: (message: string, media: any[], sid: string) =>
          loadRuntimeModule<typeof import('../inbound-media')>('src/app/api/agents/gear/whatsapp/webhook/inbound-media.ts', {
            '@/lib/services/twilio/TwilioMediaTaskService': {},
          }).unavailableWhatsAppMedia(message, media, sid) },
    },
  );
  const post = () => route.POST(new NextRequest('https://example.invalid/api/agents/gear/whatsapp/webhook', { method: 'POST' }));
  return { post, prepare, routing, actionId, claim, authenticateGearWebhook, finishGearWebhookClaim,
    insertUserActionLog, resetRequirementOnUserAction, start, runGearAgentWorkflow, supabaseAdmin,
    resolveWhatsAppReplyContext, finalizeWhatsAppAction, isCurrentWhatsAppAction, results };
}

describe('Gear WhatsApp trusted user-action handoff', () => {
  it('reuses the exact admission and prepared media after a known finalization failure', async () => {
    const h = setup();
    const webhookData = { From: 'whatsapp:+15555550100', To: 'whatsapp:+15555550101', MessageSid: 'message-1',
      Body: 'Check the attachment', NumMedia: '1', MediaUrl0: 'https://media.example.invalid/image', MediaContentType0: 'image/png' };
    h.authenticateGearWebhook.mockResolvedValue({ ok: true, claim: h.claim, webhookData });
    let entered!: () => void, release!: () => void;
    const inside = new Promise<void>(r => { entered = r; });
    const wait = new Promise<void>(r => { release = r; });
    h.prepare.mockImplementationOnce(async () => { entered(); await wait; return { message: 'prepared image', media: { status: 'ready' } }; });
    h.finalizeWhatsAppAction.mockRejectedValueOnce(Error('temporary write failure'));
    const first = h.post();
    await inside;
    expect((await h.post()).status).toBe(503);
    expect(h.routing).toHaveBeenCalledTimes(1);
    release();
    expect((await first).status).toBe(500);
    expect(h.start).not.toHaveBeenCalled();
    h.authenticateGearWebhook.mockResolvedValueOnce({ ok: true, claim: h.claim, webhookData: { ...webhookData, Body: 'Changed request' } });
    expect((await h.post()).status).toBe(409);
    expect((await h.post()).status).toBe(200);
    expect(h.prepare).toHaveBeenCalledTimes(1);
    expect(h.insertUserActionLog).toHaveBeenCalledTimes(1);
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.start.mock.calls[0][1][0]).toMatchObject({ message: 'prepared image', userMessageLogId: h.actionId });
  });

  it('cannot repeat a media effect whose result was lost; retry reports unavailable input', async () => {
    const h = setup();
    const url = 'https://media.example.invalid/image';
    h.authenticateGearWebhook.mockResolvedValue({ ok: true, claim: h.claim, webhookData: {
      From: 'whatsapp:+15555550100', To: 'whatsapp:+15555550101', MessageSid: 'message-1',
      Body: 'Use this image', NumMedia: '1', MediaUrl0: url, MediaContentType0: 'image/png',
    } });
    h.prepare.mockRejectedValueOnce(Error('upload acknowledgement lost'));
    expect((await h.post()).status).toBe(500);
    expect((await h.post()).status).toBe(200);
    expect(h.prepare).toHaveBeenCalledTimes(1);
    expect(h.insertUserActionLog).toHaveBeenCalledTimes(1);
    expect(h.start).toHaveBeenCalledTimes(1);
    const input = h.start.mock.calls[0][1][0];
    expect(input.message).not.toContain(url);
    expect(input.message).toContain('Do not infer the contents');
    expect(input.userMessageLogId).toBe(h.actionId);
  });

  it('does not restart an ambiguous workflow start when the receipt retries after a project/session change', async () => {
    const h = setup();
    const reserved = new Set<string>();
    h.insertUserActionLog.mockImplementation(async params => {
      if (reserved.has(params.actionId)) throw Object.assign(new Error('User action already reserved'), { code: '23505' });
      reserved.add(params.actionId);
      return { id: params.actionId };
    });
    h.start.mockRejectedValue(new Error('Start acknowledgement unavailable'));
    expect((await h.post()).status).toBe(500);
    h.results.remote_sessions = { user_id: 'user-1', site_id: 'other-site', instance_id: 'other-instance' };
    const replay = await h.post();
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ success: false, error: 'GEAR_MESSAGE_REQUIRES_RECONCILIATION' });
    expect(h.insertUserActionLog.mock.calls.map(([params]) => params.actionId)).toEqual([
      gearProviderActionId('whatsapp', 'message-1'),
    ]);
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it('reserves the same identity for parallel retries and starts only one workflow', async () => {
    const h = setup();
    const reserved = new Set<string>();
    h.insertUserActionLog.mockImplementation(async params => {
      if (reserved.has(params.actionId)) throw Object.assign(new Error('User action already reserved'), { code: '23505' });
      reserved.add(params.actionId);
      return { id: params.actionId };
    });
    const responses = await Promise.all([h.post(), h.post()]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 503]);
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it('keeps distinct provider events with identical text independent', async () => {
    const h = setup();
    h.insertUserActionLog.mockImplementation(async params => ({ id: params.actionId }));
    expect((await h.post()).status).toBe(200);
    h.authenticateGearWebhook.mockResolvedValue({ ok: true, claim: { ...h.claim, eventId: 'message-2' }, webhookData: {
      From: 'whatsapp:+15555550100', To: 'whatsapp:+15555550101',
      MessageSid: 'message-2', Body: 'Consulta el estado', NumMedia: '0',
    } });
    expect((await h.post()).status).toBe(200);
    expect(h.start).toHaveBeenCalledTimes(2);
    expect(new Set(h.start.mock.calls.map(([, [params]]) => params.userMessageLogId)).size).toBe(2);
  });

  it.each([undefined, null, '', '  ', 123, {}])('fails closed on invalid provider identity: %s', async MessageSid => {
    const h = setup();
    h.authenticateGearWebhook.mockResolvedValue({ ok: true, claim: h.claim, webhookData: {
      From: 'whatsapp:+15555550100', To: 'whatsapp:+15555550101', MessageSid, Body: 'Request',
    } });
    expect((await h.post()).status).toBe(500);
    expect(h.insertUserActionLog).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it('starts the workflow with the exact running action persisted for this webhook', async () => {
    const h = setup();
    const response = await h.post();
    expect(response.status).toBe(200);
    expect(h.insertUserActionLog).toHaveBeenCalledTimes(1);
    expect(h.insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: 'instance-1', siteId: 'site-1', userId: 'user-1',
      message: 'Consulta el estado',
      details: expect.objectContaining({ message_sid: 'message-1', status: 'running', gear_independent_turn: true }),
    }));
    expect(h.resetRequirementOnUserAction).not.toHaveBeenCalled();
    expect(h.start).toHaveBeenCalledWith(h.runGearAgentWorkflow, [expect.objectContaining({
      instanceId: 'instance-1', siteId: 'site-1', userId: 'user-1',
      message: 'Consulta el estado', userMessageLogId: h.actionId,
    })]);
    expect(h.insertUserActionLog.mock.invocationCallOrder[0]).toBeLessThan(h.start.mock.invocationCallOrder[0]);
    expect(h.finishGearWebhookClaim).toHaveBeenCalledWith(h.claim, 'completed');
  });

  it('never starts an unbound workflow if persisting the user action fails', async () => {
    const h = setup();
    h.insertUserActionLog.mockRejectedValue(new Error('Persistence unavailable'));
    expect((await h.post()).status).toBe(500);
    expect(h.start).not.toHaveBeenCalled();
    expect(h.resetRequirementOnUserAction).not.toHaveBeenCalled();
    expect(h.finishGearWebhookClaim).toHaveBeenCalledWith(h.claim, 'failed', expect.stringContaining('Persistence unavailable'));
  });

  it('persists and forwards the exact scoped reply target alongside the current action', async () => {
    const h = setup();
    h.authenticateGearWebhook.mockResolvedValue({ ok: true, claim: h.claim, webhookData: {
      From: 'whatsapp:+15555550100', To: 'whatsapp:+15555550101',
      MessageSid: 'message-1', Body: 'Edit this image', NumMedia: '0', OriginalRepliedMessageSid: 'image-message',
    } });
    const context = '[WhatsApp reply target: image-message]\nQuoted image reference';
    h.resolveWhatsAppReplyContext.mockResolvedValue(context);
    expect((await h.post()).status).toBe(200);
    expect(h.resolveWhatsAppReplyContext).toHaveBeenCalledWith('instance-1', 'site-1', 'user-1', 'image-message');
    expect(h.insertUserActionLog).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Edit this image',
      details: expect.objectContaining({ message_sid: 'message-1', quoted_message_sid: 'image-message' }),
    }));
    expect(h.finalizeWhatsAppAction).toHaveBeenCalledWith(expect.objectContaining({ userMessageLogId: h.actionId }),
      `Edit this image\n\n${context}`, undefined);
    expect(h.start).toHaveBeenCalledWith(h.runGearAgentWorkflow, [expect.objectContaining({
      message: `Edit this image\n\n${context}`, userMessageLogId: h.actionId,
    })]);
  });

  it('does not persist or launch work when webhook admission is denied', async () => {
    const h = setup();
    h.authenticateGearWebhook.mockResolvedValue({ ok: false, response: new NextResponse(null, { status: 503 }) });
    expect((await h.post()).status).toBe(503);
    expect(h.supabaseAdmin.rpc).not.toHaveBeenCalled();
    expect(h.insertUserActionLog).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it('does not reset requirements or start when the exact action guard denies admission', async () => {
    const h = setup();
    h.isCurrentWhatsAppAction.mockResolvedValue(false);
    expect((await h.post()).status).toBe(200);
    expect(h.resetRequirementOnUserAction).not.toHaveBeenCalled();
    expect(h.start).not.toHaveBeenCalled();
  });

  it('does not restart an action whose input was frozen by recovery before finalization', async () => {
    const h = setup();
    h.finalizeWhatsAppAction.mockResolvedValue(false);
    expect((await h.post()).status).toBe(200);
    expect(h.start).not.toHaveBeenCalled();
  });
});