import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { SendEmailParams } from '../sendgrid-service';
import { getTransactionalEmailConfigurationDiagnostic, getTransactionalEmailProvider } from './transactional-email-config';
import { mailAlert, providerId, receiptStatus, recipientHash, recordMail } from './web-mail-receipts';

type Context = { siteId: string; documentId: string; actorId: string | null };
type Mail = Pick<SendEmailParams, 'subject' | 'html' | 'text' | 'attachments'> & {
  kind: string; operationId: string; context: Context; to: string[];
};
const unavailable = () => new Error('Web mail unavailable');
function settings() {
  const secret = process.env.ENCRYPTION_KEY;
  const sender = process.env.TRANSACTIONAL_EMAIL_ZAVU_SENDER_ID?.trim();
  if (!secret || Buffer.byteLength(secret.trim()) < 32 || !sender || !providerId.safeParse(sender).success
    || getTransactionalEmailProvider() !== 'zavu' || getTransactionalEmailConfigurationDiagnostic()) throw unavailable();
  return { sender, key: createHash('sha256').update('makinari/web-mail/v1\0').update(secret).digest() };
}

export async function mailReady() {
  try {
    settings();
    const { error } = await supabaseAdmin.from('web_email_jobs').select('operation_id').limit(0);
    return !error;
  } catch { return false; }
}

export async function admitMail(mail: Mail): Promise<'created' | 'duplicate' | 'busy' | 'invalid' | 'conflict'> {
  const { sender, key } = settings();
  const { siteId, documentId, actorId } = mail.context;
  const recipients = [...new Set(mail.to.map(to => to.trim().toLowerCase()))];
  const body = JSON.stringify({ ...mail, to: recipients });
  const fingerprint = createHash('sha256').update(body).digest('hex');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`${mail.operationId}:${sender}:${fingerprint}`));
  const ciphertext = Buffer.concat([cipher.update(body, 'utf8'), cipher.final()]);
  const envelope = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64');
  const { data, error } = await supabaseAdmin.rpc('enqueue_web_email', {
    p_id: mail.operationId, p_site: siteId, p_kind: mail.kind, p_document: documentId, p_actor: actorId,
    p_fingerprint: fingerprint, p_sender: sender, p_envelope: envelope, p_recipients: recipients.map(recipientHash),
  }).abortSignal(AbortSignal.timeout(8000));
  if (error || !['created','duplicate','busy','invalid','conflict'].includes(data)) throw unavailable();
  return data;
}

export async function dispatchMail(id: string): Promise<void> {
  try {
    const { key, sender } = settings();
    const { data: job, error } = await supabaseAdmin.rpc('take_web_email', { p_id: id }).abortSignal(AbortSignal.timeout(6000));
    if (error) throw unavailable();
    if (!job) return;
    if (job.sender !== sender) throw unavailable();
    const bytes = Buffer.from(job.envelope, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${id}:${sender}:${job.fingerprint}`));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const body = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    const { kind, context, operationId, ...message }: Mail = JSON.parse(body);
    if (operationId !== id || context.siteId !== job.site || context.documentId !== job.document
      || context.actorId !== job.actor || kind !== job.kind) throw unavailable();
    if (Date.parse(job.created) < Date.now() - 900_000) {
      for (const to of message.to) await recordMail(id, recipientHash(to), sender, null, 'failed', 'expired');
      return;
    }
    const { sendGridService } = await import('../sendgrid-service');
    const result = await sendGridService.sendEmail({ ...message, categories: [kind], customArgs: { web_mail_id: id },
      idempotencyKey: `web:${kind}:${id}`, signal: AbortSignal.timeout(25_000) });
    for (const to of message.to) {
      const receipt = result.recipientResults?.find(item => item.to === to);
      const diagnostic = receipt?.diagnostic ?? (!result.recipientResults ? result.diagnostic : undefined);
      const provider = providerId.safeParse(receipt?.messageId);
      const known = provider.success ? receiptStatus(receipt?.status) : undefined;
      const rejected = diagnostic && (['configuration','validation','sender_resolution','sender_verification'].includes(diagnostic.stage)
        || (diagnostic.stage === 'dispatch' && [400,401,402,403,404,413,422,429].includes(diagnostic.httpStatus ?? 0)));
      const state = known ?? (rejected ? 'failed' : 'pending');
      await recordMail(id, recipientHash(to), sender, provider.success ? provider.data : null, state,
        diagnostic?.code ?? (state === 'pending' ? 'unconfirmed' : null));
    }
  } catch { await mailAlert('dispatch'); }
}