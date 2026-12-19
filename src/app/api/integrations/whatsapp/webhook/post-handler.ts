import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { requireDefaultChannels } from '@/lib/billing/default-channels';
import { ResourceLicenseError } from '@/lib/billing/licensed-resources';
import { BodyTooLargeError, readBoundedText } from '@/lib/security/request-body';
import { recordTelemetry } from '@/lib/status/telemetry';
import {
  claimProviderWebhookEvent,
  finishProviderWebhookEvent,
  type ProviderWebhookClaim,
} from '@/lib/services/provider-webhook-claims';

type MessageProcessor = (
  message: any,
  phoneNumber: string,
  businessAccountId: string,
  siteId: string,
) => Promise<{ success: boolean } | null>;

function hasValidMetaSignature(rawBody: string, signature: string | null): boolean {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret || !signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = `sha256=${crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex')}`;
  if (expected.length !== signature.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

export async function handleMetaWebhookPost(
  request: NextRequest,
  processMessage: MessageProcessor,
) {
  try {
    const rawBody = await readBoundedText(request, 1024 * 1024);
    const signature = request.headers.get('x-hub-signature-256');
    if (!process.env.WHATSAPP_APP_SECRET) {
      console.error('[WhatsApp webhook] WHATSAPP_APP_SECRET is not configured');
      return NextResponse.json(
        { success: false, error: 'Webhook secret not configured' },
        { status: 503 },
      );
    }
    if (!hasValidMetaSignature(rawBody, signature)) {
      console.warn('[WhatsApp webhook] Invalid or missing signature');
      return NextResponse.json(
        { success: false, error: 'Invalid signature' },
        { status: 401 },
      );
    }

    let body: any;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON' },
        { status: 400 },
      );
    }
    if (body?.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) {
      return NextResponse.json({ success: false, error: 'Invalid webhook format' }, { status: 400 });
    }

    // Meta signs the body, not the callback query string. Only the server's
    // registered callback and its paired sender ID can identify the project.
    const configuredUrl = URL.canParse(process.env.WHATSAPP_WEBHOOK_URL || '')
      ? new URL(process.env.WHATSAPP_WEBHOOK_URL!) : null;
    const ids = configuredUrl?.searchParams.getAll('site_id') || [];
    const siteId = ids.length === 1 && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(ids[0]) ? ids[0] : null;
    const numberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const requestSites = request.nextUrl.searchParams.getAll('site_id');

    for (const entry of body.entry) {
      if (!Array.isArray(entry?.changes)) continue;
      for (const change of entry.changes) {
        if (change?.field !== 'messages') continue;
        if (!Array.isArray(change.value?.messages) || !change.value.messages.length) continue;
        if (!siteId || !numberId || !/^\d{1,32}$/.test(numberId)) {
          return NextResponse.json({ success: false, error: 'Webhook binding unavailable' }, { status: 503 });
        }
        if (requestSites.length !== 1 || requestSites[0] !== siteId || change.value.metadata?.phone_number_id !== numberId) {
          return NextResponse.json({ success: false, error: 'Webhook binding mismatch' }, { status: 403 });
        }
        for (const message of change.value.messages) {
          if (typeof message?.from !== 'string' || !/^\d{1,16}$/.test(message.from)
            || typeof message.type !== 'string' || !/^[a-z_]{1,40}$/.test(message.type)
            || typeof message.id !== 'string' || !message.id || message.id.length > 512) {
            return NextResponse.json({ success: false, error: 'Invalid webhook message' }, { status: 400 });
          }
          await requireDefaultChannels(siteId);
          let claim: ProviderWebhookClaim;
          try {
            claim = await claimProviderWebhookEvent(
              'meta-whatsapp',
              message.id,
              `message.${message.type}`,
            );
          } catch {
            console.error('[WhatsApp webhook] Durable admission failed');
            return NextResponse.json(
              { success: false, error: 'Webhook admission unavailable' },
              { status: 503, headers: { 'Retry-After': '5' } },
            );
          }
          if (claim.state === 'completed') continue;
          if (claim.state === 'busy') {
            return NextResponse.json(
              { success: false, error: 'Webhook event is already processing' },
              { status: 503, headers: { 'Retry-After': '5' } },
            );
          }
          try {
            const result = await processMessage(
              message,
              message.from,
              numberId,
              siteId,
            );
            if (!result?.success) {
              throw new Error('WhatsApp message processing did not complete');
            }
            const completed = await finishProviderWebhookEvent(
              'meta-whatsapp',
              message.id,
              claim.token,
              'completed',
            );
            if (!completed) {
              throw new Error(
                'WhatsApp webhook claim ownership was lost before completion',
              );
            }
          } catch (error) {
            await finishProviderWebhookEvent(
              'meta-whatsapp',
              message.id,
              claim.token,
              'failed',
              'WhatsApp message processing did not complete',
            ).catch(() => {
              console.error('[WhatsApp webhook] Failed to record processing failure');
            });
            throw error;
          }
        }
      }
    }

    await recordTelemetry('integrations_whatsapp', 'up', 'Processed WhatsApp Webhook')
      .catch(console.error);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof ResourceLicenseError || error instanceof BodyTooLargeError) {
      return NextResponse.json({ success: false, error: 'Webhook unavailable' },
        { status: error instanceof ResourceLicenseError ? error.status : 413 });
    }
    console.error('[WhatsApp webhook] Processing failed');
    await recordTelemetry('integrations_whatsapp', 'down', 'WhatsApp Webhook error')
      .catch(console.error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 },
    );
  }
}
