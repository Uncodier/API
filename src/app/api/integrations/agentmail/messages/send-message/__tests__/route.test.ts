import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { POST } from '../route';
import { POST as metaSend } from '@/app/api/integrations/whatsapp/send/route';
import { POST as metaAgent } from '@/app/api/integrations/whatsapp/agent/route';
import { authenticateSetupUser } from '@/app/api/site/setup/setup-access';
import { SiteSetupError } from '@/app/api/site/setup/setup-request';
import { requireConnectorSiteAccess } from '@/lib/connectors/account-access';
import { ConnectorError } from '@/lib/connectors/types';
import { getSiteLicensedResources, type LicensedResources } from '@/lib/billing/licensed-resources';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: {} }));
jest.mock('@/app/api/site/setup/setup-access', () => ({ authenticateSetupUser: jest.fn() }));
jest.mock('@/lib/connectors/account-access', () => ({ requireConnectorSiteAccess: jest.fn() }));
jest.mock('@/lib/billing/licensed-resources', () => ({ ...jest.requireActual('@/lib/billing/licensed-resources'), getSiteLicensedResources: jest.fn() }));
const site = randomUUID(), actor = randomUUID(), other = randomUUID(), inbox = 'support@example.org';
const input = { site_id: site, email: 'visitor@example.org', subject: 'Subject', message: 'Hello' };
const secret = randomBytes(32).toString('hex');
const bound = (owner: string) => createHmac('sha256', secret).update(JSON.stringify(['agentmail-setup/v1',owner,'inbox',inbox])).digest('hex');
const project = (plan: LicensedResources['effective_plan'], legacy: boolean | undefined = true, address = inbox): LicensedResources => ({
  effective_plan: plan, legacy_channels_allowed: legacy, social_media: [], channels: {
    connections: [{ id: 'paid', type: 'email', status: 'connected', license_suspended: false }],
    agent_email: { status: 'active', inbox_id: address },
  },
});
const call = (body: Record<string, unknown> = input) => POST(new Request('https://api.example.test/send', {
  method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
}));
const original = process.env;
let network: jest.SpyInstance;
beforeEach(() => {
  jest.resetAllMocks();
  process.env = { NODE_ENV: 'test', AGENTMAIL_API_KEY: secret };
  jest.mocked(authenticateSetupUser).mockResolvedValue(actor);
  jest.mocked(getSiteLicensedResources).mockResolvedValue(project('engine'));
  network = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('Unexpected request'); });
});
afterEach(() => { process.env = original; jest.restoreAllMocks(); });

it('authenticates the user before tenant authorization or projection', async () => {
  jest.mocked(authenticateSetupUser).mockRejectedValue(new SiteSetupError(401, 'DENIED', 'Denied'));
  expect((await call()).status).toBe(401);
  expect(requireConnectorSiteAccess).not.toHaveBeenCalled();
  expect(getSiteLicensedResources).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});
it('requires management of this specific project, never a JSON-supplied actor', async () => {
  jest.mocked(requireConnectorSiteAccess).mockRejectedValue(new ConnectorError('ACCESS_DENIED','Denied',403));
  expect((await call({ ...input, site_id: other })).status).toBe(403);
  expect(requireConnectorSiteAccess).toHaveBeenCalledWith(other, actor, true);
  expect(getSiteLicensedResources).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});
it.each([
  ['credits', false, 403], ['credits', true, 403], ['commission', false, 403], ['commission', null, 503],
] as const)('rejects raw policy %s/%s, including one paid connection', async (plan, allowed, status) => {
  jest.mocked(getSiteLicensedResources).mockResolvedValue({ ...project(plan), legacy_channels_allowed: allowed ?? undefined });
  expect((await call()).status).toBe(status);
  expect(network).not.toHaveBeenCalled();
});
it.each([{ from: inbox }, { headers: { From: inbox } }, { conversation_id: randomUUID() }, { agent_id: other }, { reply_to: inbox }])(
  'does not accept overrides or unscoped conversation context (%o)', async extra => {
    expect((await call({ ...input, ...extra })).status).toBe(400);
    expect(network).not.toHaveBeenCalled();
  });
it('rejects a foreign inbox override and a projected shared Gear address', async () => {
  expect((await call({ ...input, inbox_id: 'another@example.org' })).status).toBe(403);
  jest.mocked(getSiteLicensedResources).mockResolvedValue(project('engine', true, 'gear@makinari.email'));
  expect((await call()).status).toBe(403);
  expect(network).not.toHaveBeenCalled();
});
it('editable settings cannot adopt a provider inbox attested to another site', async () => {
  network.mockResolvedValueOnce(Response.json({ inbox_id: inbox, client_id: bound(other) }));
  const res = await call();
  expect(res.status).toBe(403);
  expect(network).toHaveBeenCalledTimes(1);
  expect(await res.text()).not.toContain(inbox);
});
it('does not dispatch if the site loses its default during attestation', async () => {
  network.mockResolvedValueOnce(Response.json({ inbox_id: inbox, client_id: bound(site) }));
  jest.mocked(getSiteLicensedResources).mockResolvedValueOnce(project('engine')).mockResolvedValueOnce(project('commission', false));
  expect((await call()).status).toBe(403);
  expect(network).toHaveBeenCalledTimes(1);
});
it('sends only via the attested inbox and returns a minimal provider receipt', async () => {
  network.mockResolvedValueOnce(Response.json({ inbox_id: inbox, client_id: bound(site) }))
    .mockResolvedValueOnce(Response.json({ message_id: 'm123', thread_id: 't456', ignored: input.email }));
  const res = await call();
  expect(await res.json()).toEqual({ success: true, status: 'sent', message_id: 'm123', thread_id: 't456' });
  expect(network.mock.calls[1][0]).toBe(`https://api.agentmail.to/v0/inboxes/${encodeURIComponent(inbox)}/messages/send`);
  expect(JSON.parse(network.mock.calls[1][1].body)).toEqual({ to: [input.email], subject: 'Subject', text: 'Hello' });
});
it('does not retry or reflect provider content on an unconfirmed send', async () => {
  network.mockResolvedValueOnce(Response.json({ inbox_id: inbox, client_id: bound(site) }))
    .mockResolvedValueOnce(Response.json({ message: secret, detail: input.email }, { status: 503 }));
  const res = await call();
  expect(res.status).toBe(502);
  const text = await res.text();
  for (const value of [secret,input.email,inbox]) expect(text).not.toContain(value);
  expect(network).toHaveBeenCalledTimes(2);
});
it('retired Meta routes cannot submit inference, write conversation data or send', () => {
  expect(metaSend().status).toBe(410);
  expect(metaAgent().status).toBe(410);
  expect(network).not.toHaveBeenCalled();
  expect(getSiteLicensedResources).not.toHaveBeenCalled();
});
