import { NextResponse } from 'next/server';
import { canAccessSite } from '@/lib/security/site-access';
import { requireDefaultChannels } from '@/lib/billing/default-channels';
import { ResourceLicenseError } from '@/lib/billing/licensed-resources';

/** These legacy endpoints use a site sender, never an explicit paid connection. */
export async function templateAccess(request: Request, siteId: string) {
  if (!await canAccessSite(request, siteId)) return NextResponse.json({ success: false, error: 'Site access denied' }, { status: 403 });
  try { await requireDefaultChannels(siteId); } catch (error) {
    return NextResponse.json({ success: false, error: 'The site template channel is unavailable.' },
      { status: error instanceof ResourceLicenseError ? error.status : 503 });
  }
  return null;
}
