import { requireDefaultChannels } from '@/lib/billing/default-channels';
import { ResourceLicenseError } from '@/lib/billing/licensed-resources';
import { inboxAddress, requireBoundInbox } from './provisioning';

export const gearInbox = 'gear@makinari.email';

/** Editable settings select a mailbox but do not prove ownership in the shared account. */
export async function projectedAgentInbox(siteId: string, requested?: string) {
  const { channels } = await requireDefaultChannels(siteId);
  const row = channels.agent_email;
  const inbox = inboxAddress.safeParse(row?.inbox_id ?? row?.data?.inbox_id);
  if (!row || !['active', 'synced'].includes(row.status) || row.enabled === false
    || row.license_suspended === true || !inbox.success || inbox.data === gearInbox
    || (requested !== undefined && requested !== inbox.data)) throw new ResourceLicenseError();
  return inbox.data;
}

export async function requireSiteAgentInbox(siteId: string, requested?: string) {
  const inbox = await projectedAgentInbox(siteId, requested);
  await requireBoundInbox(siteId, inbox);
  // Do not adopt a changed default or license while provider attestation was pending.
  return projectedAgentInbox(siteId, inbox);
}
