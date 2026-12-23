import { createHash } from 'node:crypto';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { claimKey } from '@/lib/security/upstash-rest';
import { recordTelemetry } from '@/lib/status/telemetry';
import { isZavuAcceptedStatus, type ZavuReceiptStatus } from '@/lib/messaging/zavu-receipt-state';
import { inboundSender } from '../zavu/inbound-claim';

export const providerId = z.string().regex(/^[a-zA-Z0-9_-]{1,200}$/).refine(value => value !== 'unknown');
export const recipientHash = (address: string) => createHash('sha256')
  .update(address.trim().replace(/^email:/i, '').toLowerCase()).digest('hex');
export const receiptStatus = (state: unknown) => state === 'failed' || isZavuAcceptedStatus(state) ? state : undefined;
export function failureCategory(code: unknown) {
  if (code === 'EMAIL_INVALID_RECIPIENT' || code === 'EMAIL_DOMAIN_NOT_FOUND') return 'invalid_address';
  return code === 'Transient' ? 'transient' : 'delivery_failed';
}

export async function mailAlert(reason: 'dispatch' | 'storage' | 'unresolved' | 'review' | 'delivery_failed' | 'provider_auth') {
  try {
    const gate = await claimKey(`web-mail:alert:${reason}`, 900);
    if (gate.state === 'contended') return;
    console.error('Web email incident', { reason });
    await recordTelemetry('notifications_email', 'degraded', `Web email: ${reason}`);
  } catch { console.error('Web email monitoring unavailable', { reason }); }
}

export async function recordMail(id: string, recipient: string, sender: string, provider: string | null,
  state: ZavuReceiptStatus | 'pending', reason: string | null = null) {
  const { data, error } = await supabaseAdmin.rpc('record_web_email', {
    p_id: id, p_hash: recipient, p_sender: sender, p_provider: provider, p_state: state, p_reason: reason,
  }).abortSignal(AbortSignal.timeout(4000));
  if (error) throw new Error('Email receipt storage unavailable');
  if (data === true && state === 'failed') await mailAlert(reason === 'provider_auth_failed' ? 'provider_auth' : 'delivery_failed');
  return data === true;
}

const lifecycle = z.object({
  type: z.string(), data: z.object({ channel: z.literal('email'), direction: z.literal('outbound').optional(),
    messageId: providerId, to: z.string().min(1).max(270), status: z.string().optional(), errorCode: z.unknown(),
    metadata: z.object({ web_mail_id: z.string().uuid().optional() }).nullish() }),
  metadata: z.object({ web_mail_id: z.string().uuid().optional() }).nullish(),
});

// Called only after the Zavu signature and durable event claim were verified.
export async function reconcileWebMail(event: unknown, site?: string, connection?: string) {
  const parsed = lifecycle.safeParse(event);
  const sender = inboundSender(event);
  if (!parsed.success || !sender || sender !== process.env.TRANSACTIONAL_EMAIL_ZAVU_SENDER_ID?.trim()) return false;
  if (site !== undefined && (site !== process.env.TRANSACTIONAL_EMAIL_ZAVU_SITE_ID?.trim()
    || !connection || connection !== process.env.TRANSACTIONAL_EMAIL_ZAVU_CONNECTION_ID?.trim())) return false;
  const { type, data, metadata } = parsed.data;
  const state = receiptStatus(type.startsWith('message.') ? type.slice(8) : null);
  if (!state || (data.status && data.status !== state)) return false;
  let id = data.metadata?.web_mail_id ?? metadata?.web_mail_id;
  if (metadata?.web_mail_id && metadata.web_mail_id !== id) return false;
  if (!id) {
    const result = await supabaseAdmin.from('web_email_receipts').select('operation_id')
      .eq('provider_id', data.messageId).maybeSingle();
    if (result.error) throw new Error('Email receipt lookup unavailable');
    id = result.data?.operation_id;
  }
  if (!id) return false;
  return recordMail(id, recipientHash(data.to), sender, data.messageId, state,
    state === 'failed' ? failureCategory(data.errorCode) : null);
}