import { z } from 'zod';
import { authenticateSetupUser, authorizeChannelSetup, channelSetupFailure, readChannelSetupBody, setupSiteId } from '@/lib/billing/channel-setup-access';
import { createSiteInbox, domainName, inboxUsername, displayName } from '@/lib/integrations/agentmail/provisioning';

const input = z.object({ site_id: setupSiteId, username: inboxUsername, domain: domainName, display_name: displayName.optional() }).strict();

export async function POST(request: Request) {
  try {
    const userId = await authenticateSetupUser(request);
    const p = input.parse(await readChannelSetupBody(request));
    await authorizeChannelSetup(p.site_id, userId);
    return Response.json({ success: true, ...await createSiteInbox(p.site_id, p.domain, p.username, p.display_name) });
  } catch (error) { return channelSetupFailure(error); }
}
