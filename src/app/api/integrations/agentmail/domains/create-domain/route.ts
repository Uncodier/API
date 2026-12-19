import { z } from 'zod';
import { authenticateSetupUser, authorizeChannelSetup, channelSetupFailure, readChannelSetupBody, setupSiteId } from '@/lib/billing/channel-setup-access';
import { createSiteDomain, domainName } from '@/lib/integrations/agentmail/provisioning';

const input = z.object({ site_id: setupSiteId, domain: domainName, feedback_enabled: z.boolean() }).strict();

export async function POST(request: Request) {
  try {
    const userId = await authenticateSetupUser(request);
    const p = input.parse(await readChannelSetupBody(request));
    await authorizeChannelSetup(p.site_id, userId);
    return Response.json({ success: true, ...await createSiteDomain(p.site_id, p.domain, p.feedback_enabled) });
  } catch (error) { return channelSetupFailure(error); }
}
