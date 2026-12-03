import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { validateWithNeverBounce } from '@/lib/email-validation/providers/neverbounce';
import { WorkflowService } from '@/lib/services/workflow-service';
import { ValidationService } from './ValidationService';

interface ProviderDeliveryNotice {
  provider: 'zavu' | 'agentmail';
  siteId: string | null;
  eventId: string;
  from?: string;
  subject?: string;
  text?: string;
  /** Only set by an authenticated native hard-bounce callback, never inbound email. */
  permanentRecipients?: string[];
}

const sesDaemon = /^mailer-daemon@(?:[a-z0-9-]+\.)*amazonses\.com$/i;

function failedMailboxes(body: string): string[] {
  // Ignore the returned original. A DSN can report a different action/status
  // for each recipient. SES puts Action *before* Final-Recipient.
  const [report] = body.replace(/\r\n/g, '\n').split(/^(?:Content-Type:\s*(?:message\/rfc822|text\/rfc822-headers)|[- ]+Original Message[- ]+|From:)/im, 1);
  return report.split(/\n[ \t]*\n/).flatMap(block => {
    const lines = block.split('\n');
    const field = (name: string) => lines.filter(l => l.toLowerCase().startsWith(name + ':'));
    const recipients = field('final-recipient'), actions = field('action'), statuses = field('status');
    if (recipients.length !== 1 || actions.length !== 1 || statuses.length !== 1
      || !/^Action:\s*failed\s*$/i.test(actions[0])
      // A permanent content, policy or system failure does not mean an invalid mailbox.
      || !/^Status:\s*5\.(?:1\.(?:1|2|3|6)|2\.1)\s*$/i.test(statuses[0])) return [];
    const match = /^Final-Recipient:\s*rfc822\s*;\s*([^\s;<>]+)\s*$/i.exec(recipients[0]);
    return match ? [match[1]] : [];
  });
}

// A signed inbound-email webhook authenticates the transport, not the From header.
// Require independent evidence that this site actually sent to the target.
async function hasOutboundReceipt(siteId: string, pattern: string) {
  const { data, error } = await supabaseAdmin.from('messages').select('id, conversations!inner(site_id)')
    .eq('conversations.site_id', siteId).eq('role', 'assistant')
    .in('custom_data->delivery->>channel', ['email', 'agentmail'])
    .ilike('custom_data->delivery->details->>recipient', pattern)
    .eq('custom_data->delivery->>success', 'true').limit(1);
  if (error) throw new Error('Could not check outbound message receipt');
  if (data?.length) return true;
  const synced = await supabaseAdmin.from('synced_objects').select('id').eq('site_id', siteId)
    .eq('object_type', 'sent_email').eq('status', 'processed').ilike('metadata->>recipient', pattern).limit(1);
  if (synced.error) throw new Error('Could not check sent email receipt');
  return !!synced.data?.length;
}

/** True means a delivery notice was consumed, even if no contact should change. */
export async function handleProviderDeliveryNotice(notice: ProviderDeliveryNotice): Promise<boolean> {
  const sender = ValidationService.extractEmailFromString(notice.from || '');
  if (!notice.permanentRecipients && (!sender || !sesDaemon.test(sender))) return false;
  if (!notice.siteId) return true;
  const candidates = notice.permanentRecipients ?? failedMailboxes(notice.text || '');
  const emails = new Set(candidates.map(email => ValidationService.normalizeEmail(email)));
  for (const email of emails) {
    if (!email || email.length > 254 || /[<>;,*\\]/.test(email) || sesDaemon.test(email)) continue;
    // Escape ILIKE metacharacters so a mailbox is always an exact match.
    const pattern = email.replace(/[%_]/g, '\\$&');
    const { data, error } = await supabaseAdmin.from('leads').select('id,email')
      .eq('site_id', notice.siteId).ilike('email', pattern);
    if (error) throw new Error('Could not resolve bounced email contact');
    if (!data?.length) continue;
    if (!notice.permanentRecipients) {
      if (!await hasOutboundReceipt(notice.siteId, pattern)) continue;
      // An arbitrary sender can forge both From and a plausible DSN for a real
      // previous recipient. Never let that alone trigger destructive CRM cleanup.
      const validation = await validateWithNeverBounce(email);
      if (validation.result !== 'invalid') continue;
    }
    for (const lead of data) {
      const key = createHash('sha256').update(JSON.stringify([notice.provider, notice.siteId, notice.eventId, lead.id])).digest('hex');
      const result = await WorkflowService.getInstance().leadInvalidation({
        site_id: notice.siteId, lead_id: lead.id, email: lead.email, reason: 'invalid_email',
        bounce_details: { bounce_email_id: notice.eventId, bounce_from: sender ?? undefined, bounce_subject: notice.subject },
      }, { async: true, workflowId: `lead-invalidation-${key}`, deduplicateStart: true });
      if (!result.success) throw new Error('Could not submit bounced email to lead invalidation');
    }
  }
  return true;
}