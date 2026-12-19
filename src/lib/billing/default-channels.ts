import { getSiteLicensedResources, ResourceLicenseError, type LicensedResources } from './licensed-resources';

export function allowsDefaultChannels(resources: Pick<LicensedResources, 'effective_plan' | 'legacy_channels_allowed'>) {
  return resources?.legacy_channels_allowed === true && resources.effective_plan !== 'credits';
}

/** A tenant's raw settings, environment credentials, or sole paid sender never
 * authorize an implicit send. Caller authenticates and authorizes the site. */
export async function requireDefaultChannels(siteId: string) {
  const resources = await getSiteLicensedResources(siteId);
  if (typeof resources.legacy_channels_allowed !== 'boolean') throw new ResourceLicenseError(503);
  if (!allowsDefaultChannels(resources)) throw new ResourceLicenseError();
  return resources;
}
