import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { requireDefaultChannels } from '@/lib/billing/default-channels';
import { ResourceLicenseError } from '@/lib/billing/licensed-resources';
import { handleMetaWebhookPost } from '../post-handler';
import {
  claimProviderWebhookEvent,
  finishProviderWebhookEvent,
} from '@/lib/services/provider-webhook-claims';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: {} }));
jest.mock('@/lib/billing/default-channels', () => ({ requireDefaultChannels: jest.fn() }));
jest.mock('@/lib/services/provider-webhook-claims', () => ({
  claimProviderWebhookEvent: jest.fn(),
  finishProviderWebhookEvent: jest.fn(),
}));
jest.mock('@/lib/status/telemetry', () => ({
  recordTelemetry: jest.fn(() => Promise.resolve()),
}));

describe('Meta WhatsApp webhook durable processing', () => {
  const original = process.env;
  const secret = crypto.randomBytes(32).toString('hex');
  const token = crypto.randomUUID();
  const siteId = crypto.randomUUID();
  const numberId = '12345678912345';
  const webhook = `https://api.example.test/api/integrations/whatsapp/webhook?site_id=${siteId}`;
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{
      changes: [{
        field: 'messages',
        value: {
          metadata: { phone_number_id: numberId },
          messages: [{
            id: 'wamid.123',
            from: '15551234567',
            type: 'text',
            text: { body: 'hello' },
          }],
        },
      }],
    }],
  });

  beforeAll(() => {
    process.env = { ...original, WHATSAPP_APP_SECRET: secret, WHATSAPP_WEBHOOK_URL: webhook, WHATSAPP_PHONE_NUMBER_ID: numberId };
  });

  afterAll(() => {
    process.env = original;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (claimProviderWebhookEvent as jest.Mock).mockResolvedValue({
      state: 'claimed',
      token: token,
      expiresAt: '2026-09-20T08:05:00.000Z',
    });
    (finishProviderWebhookEvent as jest.Mock).mockResolvedValue(true);
  });

  function request(url = webhook, rawBody = body) {
    const signature = `sha256=${crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex')}`;
    return new NextRequest(
      url,
      {
        method: 'POST',
        headers: { 'x-hub-signature-256': signature },
        body: rawBody,
      },
    );
  }

  it('completes the claim only after message processing succeeds', async () => {
    const processMessage = jest.fn().mockResolvedValue({
      success: true,
      messageId: 'message-id',
      conversationId: 'conversation-id',
    });

    const response = await handleMetaWebhookPost(request(), processMessage);

    expect(response.status).toBe(200);
    expect(processMessage).toHaveBeenCalledWith(expect.any(Object), '15551234567', numberId, siteId);
    expect(finishProviderWebhookEvent).toHaveBeenCalledWith(
      'meta-whatsapp',
      'wamid.123',
      token,
      'completed',
    );
  });

  it('fails and releases the durable claim when processing is incomplete', async () => {
    const processMessage = jest.fn().mockResolvedValue(null);

    const response = await handleMetaWebhookPost(request(), processMessage);

    expect(response.status).toBe(500);
    expect(finishProviderWebhookEvent).toHaveBeenCalledWith(
      'meta-whatsapp',
      'wamid.123',
      token,
      'failed',
      'WhatsApp message processing did not complete',
    );
  });

  it.each([403, 503])('propagates license denial/outage (%d) before claim, history or automation', async status => {
    jest.mocked(requireDefaultChannels).mockRejectedValueOnce(new ResourceLicenseError(status));
    const process = jest.fn();
    expect((await handleMetaWebhookPost(request(), process)).status).toBe(status);
    expect(process).not.toHaveBeenCalled();
    expect(claimProviderWebhookEvent).not.toHaveBeenCalled();
  });

  it('rejects unsigned site overrides and wrong signed recipient number before any tenant access', async () => {
    const process = jest.fn();
    for (const req of [request(webhook.replace(siteId, crypto.randomUUID())), request(webhook, body.replace(numberId, '2222222'))]) {
      expect((await handleMetaWebhookPost(req, process)).status).toBe(403);
    }
    expect(requireDefaultChannels).not.toHaveBeenCalled();
    expect(claimProviderWebhookEvent).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
  });

  it('does not trust a caller-provided site when the registration has no site', async () => {
    process.env.WHATSAPP_WEBHOOK_URL = webhook.split('?')[0];
    try {
      expect((await handleMetaWebhookPost(request(), jest.fn())).status).toBe(503);
      expect(requireDefaultChannels).not.toHaveBeenCalled();
    } finally { process.env.WHATSAPP_WEBHOOK_URL = webhook; }
  });
});
