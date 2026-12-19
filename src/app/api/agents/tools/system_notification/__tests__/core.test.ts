import { NextRequest } from 'next/server';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { sendGridService } from '@/lib/services/sendgrid-service';
import { AgentMailSendService } from '@/lib/services/email/AgentMailSendService';
import { WhatsAppSendService } from '@/lib/services/whatsapp/WhatsAppSendService';
import { NotificationService } from '@/lib/services/notification-service';
import { getRedisClient } from '@/lib/utils/redis-client';
import { POST } from '../route';
import { notifySystemNotificationCore } from '../core';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('@/lib/services/sendgrid-service', () => ({ sendGridService: { sendEmail: jest.fn() } }));
jest.mock('@/lib/services/email/AgentMailSendService', () => ({ AgentMailSendService: { sendViaAgentMail: jest.fn() } }));
jest.mock('@/lib/services/whatsapp/WhatsAppSendService', () => ({ WhatsAppSendService: { sendMessage: jest.fn() } }));
jest.mock('@/lib/services/notification-service', () => ({
  NotificationService: { createNotification: jest.fn() }, NotificationCategory: {}, NotificationPriority: {}, NotificationType: {},
}));
jest.mock('@/lib/services/email/EmailSendService', () => ({ EmailSendService: { escapeHtml: (x: string) => x, renderMessageWithLists: (x: string) => x } }));
jest.mock('@/lib/services/team-notification-service', () => ({ TeamNotificationService: {} }));
jest.mock('@/lib/utils/redis-client', () => ({ getRedisClient: jest.fn() }));
jest.mock('@/lib/emails/brand', () => ({ EMAIL_BRAND: {}, emailBrandHeadTags: () => '', emailCtaButton: () => '' }));

const originalEnv = process.env;
const params = { site_id: 'site-1', team_member_email: 'member@example.invalid', title: 'Notice', message: 'Body', channels: ['email'] };

beforeEach(() => {
  jest.clearAllMocks();
  process.env = { NODE_ENV: 'test', TRANSACTIONAL_EMAIL_PROVIDER: 'zavu' };
  const query: any = { select: jest.fn(), eq: jest.fn(), single: jest.fn().mockResolvedValue({ data: null }) };
  query.select.mockReturnValue(query); query.eq.mockReturnValue(query);
  (supabaseAdmin.from as jest.Mock).mockReturnValue(query);
  (getRedisClient as jest.Mock).mockReturnValue({ get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK') });
  (sendGridService.sendEmail as jest.Mock).mockResolvedValue({ success: true });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { process.env = originalEnv; jest.restoreAllMocks(); });

it.each(['zavu', 'sendgrid'])('uses the configured facade exactly once for %s, never AgentMail', async provider => {
  process.env.TRANSACTIONAL_EMAIL_PROVIDER = provider;
  const result = await notifySystemNotificationCore(params);
  expect(result.email_sent).toBe(true);
  expect(sendGridService.sendEmail).toHaveBeenCalledTimes(1);
  expect(sendGridService.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: params.team_member_email, subject: params.title,
    categories: ['system-notification'], customArgs: { site_id: params.site_id } }));
  expect(AgentMailSendService.sendViaAgentMail).not.toHaveBeenCalled();
});

it.each(['failure', 'timeout'])('never falls back or retries on %s', async failure => {
  const sensitive = randomBytes(32).toString('hex');
  if (failure === 'timeout') (sendGridService.sendEmail as jest.Mock).mockRejectedValue(new Error(sensitive));
  else (sendGridService.sendEmail as jest.Mock).mockResolvedValue({ success: false });
  expect((await notifySystemNotificationCore(params)).email_sent).toBe(false);
  expect(sendGridService.sendEmail).toHaveBeenCalledTimes(1);
  expect(AgentMailSendService.sendViaAgentMail).not.toHaveBeenCalled();
  expect(JSON.stringify((console.error as jest.Mock).mock.calls)).not.toContain(sensitive);
});

it('does not send email when explicit channels omit it', async () => {
  await notifySystemNotificationCore({ ...params, channels: ['in_app'] });
  expect(sendGridService.sendEmail).not.toHaveBeenCalled();
  expect(AgentMailSendService.sendViaAgentMail).not.toHaveBeenCalled();
});

it.each([true, false])('links in-app and external channels to real routes (instance: %s)', async hasInstance => {
  const siteId = randomUUID();
  const instanceId = hasInstance ? randomUUID() : undefined;
  const userId = randomUUID();
  const query: any = { select: jest.fn(), eq: jest.fn(), single: jest.fn().mockResolvedValue({ data: { id: userId } }) };
  query.select.mockReturnValue(query); query.eq.mockReturnValue(query);
  (supabaseAdmin.from as jest.Mock).mockReturnValue(query);
  (NotificationService.createNotification as jest.Mock).mockResolvedValue({ id: randomUUID() });
  const result = await notifySystemNotificationCore({ ...params, site_id: siteId, instance_id: instanceId,
    channels: ['in_app', 'email'], phone_number: '+15555550100' });
  expect(NotificationService.createNotification).toHaveBeenCalledWith(expect.objectContaining({
    user_id: userId, message: params.message,
    related_entity_type: hasInstance ? 'instance' : 'site',
    related_entity_id: instanceId || siteId,
  }));
  expect(result.instance_url).toBe(hasInstance
    ? `https://app.uncodie.com/robots?instance=${instanceId}` : 'https://app.uncodie.com/projects');
  expect(result.notification_sent).toBe(true);
});

it('preserves WhatsApp channel handling and its success response', async () => {
  (WhatsAppSendService.sendMessage as jest.Mock).mockResolvedValue({ success: true });
  const result = await notifySystemNotificationCore({ ...params, channels: ['whatsapp'], phone_number: '+15555550100' });
  expect(result.whatsapp_sent).toBe(true); expect(result.email_sent).toBe(false);
  expect(sendGridService.sendEmail).not.toHaveBeenCalled();
  expect(NotificationService.createNotification).not.toHaveBeenCalled();
});

describe('manual POS support reports', () => {
  const site = randomUUID();
  const payload = {
    action: 'notify', ...params, site_id: site, title: 'POS sync error: checkout',
    message: `POS sync error report\nSource: Requested by a POS operator\nSite ID: ${site}\nOperation: checkout`,
  };
  const serviceKey = randomBytes(32).toString('hex');
  const headers = { 'x-pos-manual-report': '1', 'x-api-key': serviceKey };
  function post(body: object, requestHeaders: Record<string, string> = headers) {
    return POST(new NextRequest('https://api.example.invalid/api/agents/tools/system_notification', {
      method: 'POST', headers: requestHeaders, body: JSON.stringify(body),
    }));
  }

  beforeEach(() => {
    process.env.SERVICE_API_KEY = serviceKey;
    process.env.CACHE_UPSTASH_REDIS_REST_URL = 'https://redis.example.invalid';
    process.env.CACHE_UPSTASH_REDIS_REST_TOKEN = randomBytes(32).toString('hex');
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('offline'));
  });

  it('sends distinct cases despite the hourly limit, but caps all manual attempts per site', async () => {
    const standard = { get: jest.fn().mockResolvedValue('1'), set: jest.fn() };
    (getRedisClient as jest.Mock).mockReturnValue(standard);
    const automatic = await post({ ...payload, quota: 'pos-manual' }, { 'x-api-key': serviceKey });
    expect((await automatic.json()).data).toMatchObject({ rate_limited: true, email_sent: false });
    expect(standard.get).toHaveBeenCalledWith(`rate_limit:sys_notif:site_${site}:${params.team_member_email}`);
    expect(fetch).not.toHaveBeenCalled();

    let count = 0;
    jest.mocked(fetch).mockImplementation(async () => Response.json({ result: [++count, 900] }));
    for (let i = 1; i <= 11; i++) {
      const response = await post({ ...payload, site_id: i % 2 ? site : site.toUpperCase(),
        message: `${payload.message}\nQueue entry ID: ${randomUUID()}` });
      const { data } = await response.json();
      expect(data.email_sent).toBe(i <= 10);
      if (i === 11) expect(data.rate_limited).toBe(true);
    }
    const key = `rate_limit:sys_notif:pos_manual:${createHash('sha256').update(site).digest('hex')}`;
    for (const [, init] of jest.mocked(fetch).mock.calls) {
      expect(JSON.parse(String(init?.body))).toEqual(['EVAL', expect.any(String), 1, key, 900]);
    }
    expect(sendGridService.sendEmail).toHaveBeenCalledTimes(10);
    expect(standard.get).toHaveBeenCalledTimes(1);
    expect(standard.set).not.toHaveBeenCalled();
  });

  it('requires the actual service credential and a strictly email-only POS report', async () => {
    expect((await post(payload, { ...headers, 'x-api-key': randomBytes(32).toString('hex'),
      'x-api-key-data': JSON.stringify({ isService: true }) })).status).toBe(403);
    for (const patch of [{ instance_id: randomUUID() }, { channels: ['email', 'whatsapp'] },
      { title: 'Notice' }, { site_id: 'invalid' }, { message: 'Body' }, { action: 'list' }]) {
      expect((await post({ ...payload, ...patch })).status).toBe(400);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(sendGridService.sendEmail).not.toHaveBeenCalled();
  });

  it('fails closed if manual admission is unavailable', async () => {
    delete process.env.CACHE_UPSTASH_REDIS_REST_TOKEN;
    expect((await post(payload)).status).toBe(500);
    expect(getRedisClient).not.toHaveBeenCalled();
    expect(sendGridService.sendEmail).not.toHaveBeenCalled();
  });
});
