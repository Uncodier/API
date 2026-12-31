import { randomBytes, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { canToolPrincipalAccessSite, resolveToolRequestPrincipal } from '@/lib/security/tool-request-principal';
import { getCustomerSelection, resolveCustomerCredential } from '@/lib/integrations/openrouter/store';
import { GET } from '../effort/route';

jest.mock('@/lib/security/tool-request-principal', () => ({
  resolveToolRequestPrincipal: jest.fn(), canToolPrincipalAccessSite: jest.fn(),
}));
jest.mock('@/lib/security/assistant-instance-access', () => ({ assistantUserDatabase: jest.fn() }));
jest.mock('@/lib/integrations/openrouter/store', () => ({ getCustomerSelection: jest.fn(), resolveCustomerCredential: jest.fn() }));
jest.mock('@/lib/services/ai/customer-chat-client', () => ({ customerChatClient: jest.fn() }));

const userId = randomUUID(), siteId = randomUUID();
const principal = { internal: false, userId, userSession: true as const, siteId: null };
const access = { actor_id: userId, site_id: siteId, role: 'collaborator', location_restricted: false, blocked_screens: [] };
const rpc = jest.fn();
const previous = process.env.OPENROUTER_ROUTING_STORAGE_READY;
const query = `site_id=${siteId}`;
function request(search = query) {
  return new NextRequest(`https://api.test/api/robots/instance/assistant/effort?${search}`, {
    headers: { authorization: `Bearer ${randomBytes(24).toString('hex')}` },
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  process.env.OPENROUTER_ROUTING_STORAGE_READY = 'true';
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValue(principal);
  jest.mocked(canToolPrincipalAccessSite).mockResolvedValue(true);
  (assistantUserDatabase as jest.Mock).mockReturnValue({ rpc });
  rpc.mockImplementation(async name => ({ data: name === 'user_can' ? true : access }));
  (getCustomerSelection as jest.Mock).mockResolvedValue({ siteId, connectionId: randomUUID(), policyVersion: 2, credentialVersion: 3 });
});
afterAll(() => {
  if (previous === undefined) delete process.env.OPENROUTER_ROUTING_STORAGE_READY;
  else process.env.OPENROUTER_ROUTING_STORAGE_READY = previous;
});

it.each([
  { toolsId: 'vendor/customer-model', supported: true },
  { toolsId: 'openai/gpt-6', supported: false },
])('uses the actual tools catalog, not text route or model family: $toolsId', async ({ toolsId, supported }) => {
  const policy = (modelId: string) => ({ mode: 'manual', status: 'available', modelId });
  const model = (id: string, reasoning: boolean) => ({ id, inputModalities: ['text'], outputModalities: ['text'],
    supportedParameters: reasoning ? ['tools', 'reasoning'] : ['tools'] });
  const apiKey = randomBytes(24).toString('hex');
  (resolveCustomerCredential as jest.Mock).mockResolvedValue({ apiKey,
    capabilities: { tools: policy(toolsId), text: policy('other/text') },
    catalog: [model(toolsId, supported), model('other/text', !supported)],
  });
  const result = await GET(request());
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toContain('no-store');
  const text = await result.text();
  expect(text).not.toContain(apiKey);
  expect(text).not.toContain(toolsId);
  expect(JSON.parse(text)).toEqual({ supported, brain: false });
  expect(canToolPrincipalAccessSite).toHaveBeenCalledWith(principal, siteId);
  expect(rpc.mock.calls).toEqual([['user_can', { p_site_id: siteId, p_command: 'update' }],
    ['read_workspace_screen_scope', { p_site_id: siteId }]]);
  expect(getCustomerSelection).toHaveBeenCalledWith(siteId);
});

it('advertises the ten levels only for an opted-in account with both models', async () => {
  const catalog = ['vendor/fixed', 'openai/gpt-6.2-sol', 'openai/gpt-6.3-astra'].map(id => ({
    id, inputModalities: ['text'], outputModalities: ['text'], supportedParameters: ['tools', 'reasoning'],
  }));
  (resolveCustomerCredential as jest.Mock).mockResolvedValue({ apiKey: randomBytes(24).toString('hex'), catalog,
    capabilities: { tools: { modelId: catalog[0].id, mode: 'manual', status: 'available', brain: true } } });
  expect(await (await GET(request())).json()).toEqual({ supported: true, brain: true });
  catalog.pop();
  expect((await GET(request())).status).toBe(503);
});

it('uses the instance profile on platform without resolving customer credentials', async () => {
  process.env.OPENROUTER_ROUTING_STORAGE_READY = 'false';
  expect(await (await GET(request())).json()).toEqual({ supported: true, brain: true });
  expect(getCustomerSelection).not.toHaveBeenCalled();
  expect(resolveCustomerCredential).not.toHaveBeenCalled();
});

it('does not convert unavailable or revoked customer routes into false or expose details', async () => {
  const sensitive = randomBytes(24).toString('hex');
  jest.mocked(resolveCustomerCredential).mockRejectedValueOnce(new Error(sensitive));
  const result = await GET(request());
  expect(result.status).toBe(503);
  const text = await result.text();
  expect(text).not.toContain(sensitive);
  expect(JSON.parse(text)).toEqual({});
});

it('requires only a validated site and a currently authorized interactive principal', async () => {
  for (const search of ['site_id=invalid', `${query}&user_id=${userId}`, `${query}&${query}`, `${query}&payer=platform`]) {
    expect((await GET(request(search))).status).toBe(400);
  }
  const key = request();
  key.headers.set('x-api-key', randomUUID());
  expect((await GET(key)).status).toBe(401);
  jest.mocked(resolveToolRequestPrincipal).mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ internal: true, userId: null, siteId: null })
    .mockResolvedValueOnce({ internal: false, userId, siteId });
  jest.mocked(canToolPrincipalAccessSite).mockResolvedValueOnce(false);
  for (const status of [401, 403, 403, 403]) expect((await GET(request())).status).toBe(status);
  expect(assistantUserDatabase).not.toHaveBeenCalled();
  expect(getCustomerSelection).not.toHaveBeenCalled();
});

it('checks update, actor, tenant, location and screen scope before routing', async () => {
  rpc.mockResolvedValueOnce({ data: false });
  expect((await GET(request())).status).toBe(403);
  for (const invalid of [{ actor_id: randomUUID() }, { site_id: randomUUID() }, { location_restricted: true },
    { blocked_screens: ['aiWorkspace'] }, { blocked_screens: null }]) {
    rpc.mockResolvedValueOnce({ data: true }).mockResolvedValueOnce({ data: { ...access, ...invalid } });
    expect((await GET(request())).status).toBe(403);
  }
  rpc.mockResolvedValueOnce({ error: {} });
  expect((await GET(request())).status).toBe(503);
  expect(getCustomerSelection).not.toHaveBeenCalled();
});