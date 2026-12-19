import { deleteInbox, verifyDomain, getZoneFile } from '@/lib/integrations/agentmail/agentmail-service';
import { z } from 'zod';
import { authorizeChannelSetup, setupSiteId, SiteSetupError } from '@/lib/billing/channel-setup-access';
import { boundDomain, requireBoundInbox, domainName, inboxAddress, inboxUsername, displayName, createSiteDomain, createSiteInbox } from '@/lib/integrations/agentmail/provisioning';

export const configureEmailSchema = z.object({
  site_id: setupSiteId,
  action: z.enum(['create_domain', 'create_inbox', 'delete_inbox', 'verify_domain', 'check_domain_exists', 'get_domain_info', 'get_zone_file']),
  domain: domainName.optional(), domain_id: domainName.optional(), inbox_id: inboxAddress.optional(),
  username: inboxUsername.optional(), display_name: displayName.optional(), feedback_enabled: z.boolean().optional(),
}).strict();
export type ConfigureEmailBody = z.infer<typeof configureEmailSchema>;
export type ConfigureEmailAction = ConfigureEmailBody['action'];

export async function configureEmailCore(input: ConfigureEmailBody, userId: string) {
  const p = configureEmailSchema.parse(input);
  const { site_id: siteId, action } = p;
  await authorizeChannelSetup(siteId, userId);
  const success = (data: unknown) => ({ success: true, action, data });
  const invalid = (message: string): never => { throw new SiteSetupError(400, 'INVALID_REQUEST', message); };
  if (action === 'create_domain') return success(await createSiteDomain(siteId, p.domain ?? invalid('Domain is required.'), p.feedback_enabled ?? false));
  if (action === 'create_inbox') return success(await createSiteInbox(siteId, p.domain ?? invalid('Domain is required.'), p.username ?? invalid('Username is required.'), p.display_name));
  if (action === 'delete_inbox') {
    const inbox = p.inbox_id ?? invalid('Inbox is required.');
    await requireBoundInbox(siteId, inbox);
    await deleteInbox(inbox);
    return success({ deleted: true, inbox_id: inbox });
  }
  const domain = p.domain_id ?? p.domain ?? invalid('Domain is required.');
  const row = await boundDomain(siteId, domain);
  switch (action) {
    case 'verify_domain': return success(await verifyDomain(domain));
    case 'get_zone_file': return success({ domain_id: domain, zone_file: await getZoneFile(domain) });
    case 'check_domain_exists': return success({ domain, exists: true });
    case 'get_domain_info': return success(row);
  }
}
