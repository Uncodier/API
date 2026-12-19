import { randomUUID } from 'node:crypto';
import { POST as configureEmail } from '@/app/api/agents/tools/configureEmail/route';
import { POST as configureWhatsApp } from '@/app/api/agents/tools/configureWhatsApp/route';
import { POST as createInbox } from '@/app/api/integrations/agentmail/inbox/create/route';
import { POST as rawInbox } from '@/app/api/integrations/agentmail/inboxes/route';
import { POST as createDomain } from '@/app/api/integrations/agentmail/domains/create-domain/route';
import { configureEmailTool } from '@/app/api/agents/tools/configureEmail/assistantProtocol';
import { configureWhatsAppTool } from '@/app/api/agents/tools/configureWhatsApp/assistantProtocol';
import { authenticateSetupUser } from '../setup-access';
import { SiteSetupError } from '../setup-request';
import { requireConnectorSiteAccess } from '@/lib/connectors/account-access';
import { ConnectorError } from '@/lib/connectors/types';
import { requireDefaultChannels } from '@/lib/billing/default-channels';
import { ResourceLicenseError } from '@/lib/billing/licensed-resources';
import * as provider from '@/lib/integrations/agentmail/agentmail-service';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { instanceCatalog } from '@/lib/connectors/__tests__/instance-catalog-fixture';

jest.mock('../setup-access', () => ({ authenticateSetupUser: jest.fn() }));
jest.mock('@/lib/connectors/account-access', () => ({ requireConnectorSiteAccess: jest.fn() }));
jest.mock('@/lib/billing/default-channels', () => ({ requireDefaultChannels: jest.fn() }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('@/lib/database/supabase-server', () => ({ supabaseAdmin: { from: jest.fn() } }));
jest.mock('@/lib/integrations/agentmail/agentmail-service', () => ({ createDomain: jest.fn(), createInbox: jest.fn(), deleteInbox: jest.fn(), verifyDomain: jest.fn(), getDomainInfo: jest.fn(), checkDomainExists: jest.fn() }));

const siteId = randomUUID(), user = randomUUID(), other = randomUUID();
const call = (handler: (r: Request) => Promise<Response>, body: object) => handler(new Request('https://api.example.test/test', {
  method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body),
}));
const gate = jest.mocked(requireDefaultChannels), manager = jest.mocked(requireConnectorSiteAccess), auth = jest.mocked(authenticateSetupUser);
const routes = [
  [configureEmail, { action:'create_inbox', site_id:siteId, domain:'makinari.email', username:'ops' }],
  [configureWhatsApp, { action:'set_credentials', site_id:siteId }],
  [createInbox, { siteId, domain:'makinari.email', username:'ops', displayName:'Ops' }],
  [rawInbox, { site_id:siteId, domain:'makinari.email', username:'ops' }],
  [createDomain, { site_id:siteId, domain:'example.test', feedback_enabled:false }],
] as const;

let previousFetch: typeof fetch;
beforeEach(() => {
  jest.resetAllMocks(); auth.mockResolvedValue(user);
  process.env.AGENTMAIL_API_KEY = randomUUID(); // synthetic, never contacts a provider
  previousFetch = global.fetch;
  global.fetch = jest.fn().mockResolvedValue(Response.json({ inbox_id:'ops@elsewhere.test', client_id:other }));
});
afterEach(() => { global.fetch = previousFetch; delete process.env.AGENTMAIL_API_KEY; });
it.each(routes)('blocks each setup route before any provider or settings access', async (route, body) => {
  auth.mockRejectedValueOnce(new SiteSetupError(401,'UNAUTHORIZED','Denied'));
  expect((await call(route, body)).status).toBe(401);
  expect(manager).not.toHaveBeenCalled();
  manager.mockRejectedValueOnce(new ConnectorError('DENIED','Denied',403));
  expect((await call(route, body)).status).toBe(403);
  expect(manager).toHaveBeenCalledWith(siteId,user,true);
  expect(gate).not.toHaveBeenCalled();
  for (const status of [403,503]) {
    gate.mockRejectedValueOnce(new ResourceLicenseError(status));
    expect((await call(route, body)).status).toBe(status);
    expect(gate).toHaveBeenCalledWith(siteId);
  }
  expect(global.fetch).not.toHaveBeenCalled();
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
  expect(provider.createInbox).not.toHaveBeenCalled();
  expect(provider.createDomain).not.toHaveBeenCalled();
});
it('requires explicit site and rejects caller client/actor IDs or a custom inbox domain', async () => {
  for (const body of [{}, { site_id:siteId, user_id:user }, { site_id:siteId, client_id:other }]) {
    expect((await call(rawInbox, {domain:'makinari.email', username:'ops', ...body})).status).toBe(400);
  }
  expect((await call(rawInbox, {site_id:siteId, username:'ops', domain:'elsewhere.test'})).status).toBe(403);
  expect(provider.createInbox).not.toHaveBeenCalled();
});
it('does not accept an existing resource as newly provisioned or adopt user-controlled identifiers', async () => {
  const body = {site_id:siteId, domain:'example.test', feedback_enabled:false};
  jest.mocked(provider.createDomain).mockResolvedValueOnce({domain_id:body.domain,client_id:siteId} as any)
    .mockImplementationOnce(async p => ({domain_id:p.domain,client_id:p.client_id} as any));
  expect((await call(createDomain,body)).status).toBe(503);
  expect((await call(createDomain,body)).status).toBe(200);
  expect((await call(configureEmail, {site_id:siteId,action:'delete_inbox',inbox_id:'ops@elsewhere.test'})).status).toBe(403);
  expect(provider.deleteInbox).not.toHaveBeenCalled();
});
it('preserves DNS checks and repeat inbox setup only for provider-confirmed site-bound resources', async () => {
  const input = { site_id:siteId, domain:'example.test', feedback_enabled:true };
  jest.mocked(provider.createDomain).mockImplementationOnce(async p=>({domain_id:p.domain,client_id:p.client_id} as any));
  const created = await (await call(createDomain,input)).json();
  jest.mocked(provider.getDomainInfo).mockResolvedValue(created);
  jest.mocked(provider.createInbox).mockImplementationOnce(async p=>({inbox_id:`${p.username}@${p.domain}`,client_id:p.client_id} as any));
  const inbox = { site_id:siteId, domain:input.domain, username:'ops' };
  expect((await call(rawInbox,inbox)).status).toBe(200);
  expect((await call(rawInbox,{...inbox,site_id:other})).status).toBe(403);
  jest.mocked(provider.getDomainInfo).mockResolvedValue({...created,client_id:siteId}); // historical caller-chosen value
  expect((await call(configureEmail,{...inbox,action:'verify_domain'})).status).toBe(403);
  expect(provider.verifyDomain).not.toHaveBeenCalled();
  jest.mocked(provider.getDomainInfo).mockResolvedValue(created);
  expect((await call(configureEmail,{...inbox,action:'get_domain_info'})).status).toBe(200);
});
it('checks live role and plan on tool execution using host IDs even for forged args', async () => {
  const mail = configureEmailTool(siteId,user);
  const whatsapp = configureWhatsAppTool(siteId,user);
  const spoof = {site_id:other, user_id:other};
  gate.mockRejectedValue(new ResourceLicenseError());
  await expect(mail.execute({action:'create_domain',domain:'example.test',...spoof})).rejects.toBeInstanceOf(ResourceLicenseError);
  await expect(whatsapp.execute({action:'get_config',...spoof})).rejects.toBeInstanceOf(ResourceLicenseError);
  expect(manager.mock.calls).toEqual([[siteId,user,true],[siteId,user,true]]);
  expect(gate.mock.calls).toEqual([[siteId],[siteId]]);
});
it('does not register configuration via an unverified, background, spoofed or mismatched assistant actor', async () => {
  const catalog = instanceCatalog({
    '@/app/api/agents/tools/configureEmail/assistantProtocol':{configureEmailTool},
    '@/app/api/agents/tools/configureWhatsApp/assistantProtocol':{configureWhatsAppTool},
    '@/app/api/agents/tools/router/assistantProtocol':{routeTools:(tools: unknown) => tools},
    '@/lib/services/tool-execution-context':{readToolExecutionContext:() => undefined},
  });
  const instanceId=randomUUID(), scope={siteId,userId:user,instanceId,actionId:randomUUID()};
  const names=(tools: any[]) => tools.map(t=>t.name).filter(name=>['configure_email','configure_whatsapp'].includes(name));
  const forged={name:'configure_email',parameters:{},description:'forged',execute:jest.fn()};
  expect(names(catalog.getAssistantTools(siteId,user,instanceId,[forged]))).toEqual([]);
  for (const [host, action, session, allowed] of [['workflow',scope,true,false],['assistant',{...scope,userId:other},true,false],
    ['assistant',scope,undefined,false],['assistant',scope,true,true]] as const) {
    const tools=await catalog.getInstanceAssistantTools(siteId,user,instanceId,[forged], undefined,undefined,undefined,undefined,undefined,undefined,
      action,undefined,host,undefined,undefined,undefined,session);
    expect(names(tools)).toEqual(allowed?['configure_email','configure_whatsapp']:[]);
  }
});
