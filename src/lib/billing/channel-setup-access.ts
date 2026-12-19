import { z } from 'zod';
import { authenticateSetupUser } from '@/app/api/site/setup/setup-access';
import { SiteSetupError } from '@/app/api/site/setup/setup-request';
import { requireConnectorSiteAccess } from '@/lib/connectors/account-access';
import { ConnectorError } from '@/lib/connectors/types';
import { BodyTooLargeError, readBoundedText } from '@/lib/security/request-body';
import { requireDefaultChannels } from './default-channels';
import { ResourceLicenseError } from './licensed-resources';

export const setupSiteId = z.string().uuid().transform(id => id.toLowerCase());
export { authenticateSetupUser, SiteSetupError };

/** userId comes from a verified bearer or the authenticated interactive host, never JSON. */
export async function authorizeChannelSetup(siteId: string, userId: string) {
  if (!setupSiteId.safeParse(userId).success) throw new SiteSetupError(401, 'UNAUTHORIZED', 'Sign in to configure channels.');
  await requireConnectorSiteAccess(setupSiteId.parse(siteId), userId, true);
  await requireDefaultChannels(siteId);
}

export async function readChannelSetupBody(request: Request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new SiteSetupError(415, 'INVALID_REQUEST', 'JSON content type required.');
  }
  return JSON.parse(await readBoundedText(request, 16 * 1024)) as unknown;
}

export function channelSetupFailure(error: unknown) {
  const status = error instanceof ResourceLicenseError || error instanceof ConnectorError || error instanceof SiteSetupError
    ? error.status : error instanceof BodyTooLargeError ? 413 : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 503;
  const message = error instanceof ResourceLicenseError && status === 403 ? 'Use an explicitly licensed agent channel connection instead.'
    : status === 403 ? 'Channel setup is unavailable for this site.' : status === 401 ? 'Sign in to configure channels.'
    : status < 500 ? 'Invalid channel setup request.' : 'Channel setup could not be verified or completed.';
  return Response.json({ success: false, error: { message } }, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
