import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { SiteSetupError } from '@/lib/billing/channel-setup-access';
import { createDomain, createInbox, getDomainInfo, type CreateDomainResponse } from './agentmail-service';

export const domainName = z.string().trim().toLowerCase().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
export const inboxUsername = z.string().trim().toLowerCase().max(64).regex(/^[a-z0-9](?:[a-z0-9._+-]*[a-z0-9])?$/);
export const inboxAddress = z.string().trim().toLowerCase().email().max(254);
export const displayName = z.string().trim().min(1).max(128);
export const sharedDomain = 'makinari.email';
const denied = () => new SiteSetupError(403, 'UNAVAILABLE', 'This resource is unavailable for this site.');
const unavailable = () => new SiteSetupError(503, 'UNCONFIRMED', 'Resource ownership could not be confirmed.');

// The API key is never returned. Domain-separated, fixed-size client IDs bind a provider
// record to one site, resource kind and exact address. A plain historical site_id is not proof.
function reference(siteId: string, kind: 'domain' | 'inbox', id: string) {
  const key = process.env.AGENTMAIL_API_KEY;
  if (!key) throw unavailable();
  return createHmac('sha256',key).update(JSON.stringify(['agentmail-setup/v1', siteId, kind, id])).digest('hex');
}

export async function boundDomain(siteId: string, domain: string): Promise<CreateDomainResponse> {
  if (domain === sharedDomain) throw denied();
  const result = await getDomainInfo(domain);
  if (result?.domain_id !== domain || result.client_id !== reference(siteId,'domain',domain)) throw denied();
  return result;
}
export async function createSiteDomain(siteId: string, domain: string, feedback_enabled: boolean) {
  if (domain === sharedDomain) throw denied();
  const client_id = reference(siteId,'domain',domain);
  const created = await createDomain({ domain, feedback_enabled, client_id });
  if (created.domain_id !== domain || created.client_id !== client_id) throw unavailable();
  return created;
}
export async function createSiteInbox(siteId: string, domain: string, username: string, name?: string, verified?: CreateDomainResponse) {
  if (domain !== sharedDomain && (verified?.domain_id !== domain || verified.client_id !== reference(siteId,'domain',domain))) {
    await boundDomain(siteId, domain);
  }
  const id = `${username}@${domain}`, client_id = reference(siteId,'inbox',id);
  const created = await createInbox({ domain, username, display_name: name, client_id });
  if (created.inbox_id !== id || created.client_id !== client_id) throw unavailable();
  return created;
}
export async function requireBoundInbox(siteId: string, inbox: string) {
  const key = process.env.AGENTMAIL_API_KEY;
  if (!key) throw unavailable();
  const response = await fetch(`https://api.agentmail.to/v0/inboxes/${encodeURIComponent(inbox)}`, {
    headers: { Authorization: `Bearer ${key}` }, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw denied();
  const row = await response.json();
  if (row?.inbox_id !== inbox || row.client_id !== reference(siteId,'inbox',inbox)) throw denied();
}
