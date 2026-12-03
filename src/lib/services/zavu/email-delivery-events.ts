import { handleProviderDeliveryNotice } from '@/lib/services/email/provider-delivery-notice';
import { inboundBinding, inboundSender } from './inbound-claim';
import { findSettingsForSender } from './webhook-handlers';

// https://www.zavu.dev/docs/api-reference/send-a-message (email address validation).
// `bounce` lacks permanence; `EMAIL_RECIPIENT_SUPPRESSED` also covers complaints.
// `hard_bounce` is documented as a suppression reason, not a webhook errorCode.
const permanentEmailErrors = new Set(['EMAIL_INVALID_RECIPIENT', 'EMAIL_DOMAIN_NOT_FOUND']);

export async function handleZavuEmailFailure(event: any, eventId: string, verifiedSiteId?: string, verifiedConnectionId?: string) {
  const data = event.data;
  if (event.type !== 'message.failed' || data?.channel !== 'email'
    || (data.direction != null && data.direction !== 'outbound') || (data.status != null && data.status !== 'failed')
    || typeof data.errorCode !== 'string' || !permanentEmailErrors.has(data.errorCode.toUpperCase())
    || typeof data.to !== 'string' || !data.to.trim()) return;

  const sender = inboundSender(event);
  if (!sender) return;
  const sites = await findSettingsForSender(sender, { skipCache: true });
  const binding = inboundBinding(sites, sender, 'email', verifiedSiteId);
  if (verifiedSiteId !== undefined && (!binding || binding.connectionId !== verifiedConnectionId)) {
    throw new Error('Zavu email delivery connection changed after verification');
  }
  if (!binding) return;
  await handleProviderDeliveryNotice({ siteId: binding.siteId, provider: 'zavu', eventId,
    permanentRecipients: [data.to.replace(/^email:/i, '')] });
}