import { afterEach, expect, jest, test } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { activeSchemaInventory, appsRegistry, firstProductProjection } from '../apps-http-registry';

const project = 'faxxouxekfwxvexoitxv';
const origin = `https://${project}.supabase.co`;
const env = {
  NODE_ENV: 'test' as const,
  APPS_SUPABASE_URL: origin,
  APPS_SUPABASE_ANON_KEY: `sb_publishable_${randomBytes(24).toString('hex')}`,
  APPS_SUPABASE_SERVICE_KEY: randomBytes(32).toString('hex'),
};
const headers = { 'sb-project-ref': project, 'Content-Range': '0-0/*' };
const row = (id = randomUUID()) => ({ requirement_id: id, schema: 'app_' + id.replaceAll('-', '').slice(0, 24) });
afterEach(() => { jest.restoreAllMocks(); });

test('products are read once over HTTPS with only two fields and no redirected or partial response', async () => {
  const config = { ...env, APPS_SUPABASE_SERVICE_KEY: `sb_secret_${randomBytes(32).toString('hex')}` };
  const page = [{ id: randomUUID(), name: 'café' }];
  const source = { ...headers, 'content-profile': 'public' };
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(page, { headers: source }));
  expect(JSON.parse((await firstProductProjection(config)).toString())).toEqual(page);
  expect(send).toHaveBeenCalledWith(`${origin}/rest/v1/products?select=id,name&order=id.asc&limit=10`,
    expect.objectContaining({ method: 'GET', redirect: 'error' }));
  for (const response of [Response.json([], { headers: source }), Response.json(page, { headers: source, status: 429 }),
    Response.json(page, { headers }), Response.json([{ ...page[0], extra: true }], { headers: source })]) {
    send.mockResolvedValueOnce(response);
    await expect(firstProductProjection(config)).rejects.toThrow('Apps product projection not verified');
  }
  expect(send).toHaveBeenCalledTimes(5);
});

test('explicit service access stays on the fixed registry, with no fallback or privileged bearer for opaque keys', async () => {
  const key = `sb_secret_${randomBytes(32).toString('hex')}`;
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { headers }));
  const config = { ...env, APPS_SUPABASE_SERVICE_KEY: key };
  const result = await appsRegistry('head', undefined, config, 'service');
  expect(result).toEqual({ state: 'head_only' });
  expect(JSON.stringify(result)).not.toContain(key);
  const [url, init] = send.mock.calls[0];
  expect(String(url)).toBe(`${origin}/rest/v1/apps_tenants?select=schema&limit=0`);
  expect(init?.method).toBe('HEAD');
  expect(new Headers(init?.headers).get('apikey')).toBe(key);
  expect(new Headers(init?.headers).has('authorization')).toBe(false);
  for (const override of [{ APPS_SUPABASE_SERVICE_KEY: '' }, { APPS_SUPABASE_SERVICE_KEY: env.APPS_SUPABASE_ANON_KEY },
    { APPS_SUPABASE_URL: 'https://another.invalid' }]) {
    expect(await appsRegistry('page', undefined, { ...config, ...override }, 'service')).toEqual({ state: 'unverified' });
  }
  expect(send).toHaveBeenCalledTimes(1);
});

test('legacy service JWT requires exact project and role, never retries after denial', async () => {
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { headers, status: 403 }));
  for (const [ref, role, state] of [[project, 'anon', 'unverified'], ['wrong', 'service_role', 'unverified'],
    [project, 'service_role', 'denied']]) {
    const key = [randomBytes(16), Buffer.from(JSON.stringify({ ref, role })), randomBytes(32)]
      .map(value => value.toString('base64url')).join('.');
    const result = await appsRegistry('page', undefined, { ...env, APPS_SUPABASE_SERVICE_KEY: key }, 'service');
    expect(result).toEqual({ state });
    expect(JSON.stringify(result)).not.toContain(key);
  }
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' });
});

test.each([401, 403, 429, 500])('HEAD %s never retries or switches identity', async status => {
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status, headers }));
  expect(await appsRegistry('head', undefined, env)).toEqual({
    state: status === 429 ? 'throttled' : status === 500 ? 'unverified' : 'denied',
  });
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0];
  expect(String(url)).toBe(`${origin}/rest/v1/apps_tenants?select=schema&limit=0`);
  expect(init).toMatchObject({ method: 'HEAD', redirect: 'error', cache: 'no-store' });
  expect(JSON.stringify(init)).not.toContain(env.APPS_SUPABASE_SERVICE_KEY);
});

test('rejects unapproved origins, credentials and cursors before any network request', async () => {
  const send = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected'));
  for (const bad of [{ APPS_SUPABASE_URL: 'https://another.invalid' },
    { APPS_SUPABASE_ANON_KEY: '' }, { APPS_SUPABASE_ANON_KEY: env.APPS_SUPABASE_SERVICE_KEY }]) {
    expect(await appsRegistry('page', undefined, { ...env, ...bad })).toEqual({ state: 'unverified' });
  }
  expect(await appsRegistry('page', 'bad&select=*', env)).toEqual({ state: 'unverified' });
  expect(send).not.toHaveBeenCalled();
});

test('only returns ordered, bound registry metadata and does not infer global completion', async () => {
  const [first, second] = [randomUUID(), randomUUID()].sort();
  const item = row(second);
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json([item], { headers }))
    .mockResolvedValueOnce(Response.json([], { headers: { ...headers, 'Content-Range': '*/*' } }));
  expect(await appsRegistry('page', first, env)).toEqual({ state: 'visible_page', rows: [item], cursor: second });
  const url = new URL(String(send.mock.calls[0][0]));
  expect(url.searchParams.get('requirement_id')).toBe(`gt.${first}`);
  expect(url.searchParams.get('select')).toBe('requirement_id,schema');
  expect(url.searchParams.get('limit')).toBe('10');
  expect(await appsRegistry('page', second, env)).toEqual({ state: 'empty_visible_page' });
});

test('rejects unexpected data, overflow, stale cursors, wrong project and ambiguous requests', async () => {
  const send = jest.spyOn(globalThis, 'fetch');
  const item = row();
  for (const response of [Response.json([item], { headers: { ...headers, 'sb-project-ref': 'other' } }),
    Response.json([{ ...item, user_id: randomUUID() }], { headers }), Response.json([{ ...item, schema: 'private' }], { headers }),
    Response.json([item, item], { headers: { ...headers, 'Content-Range': '0-1/*' } }),
    Response.json([item], { headers: { ...headers, 'Content-Range': '0-2/*' } }),
    Response.json(['x'.repeat(16385)], { headers })]) {
    send.mockResolvedValueOnce(response);
    expect(await appsRegistry('page', undefined, env)).toEqual({ state: 'unverified' });
  }
  send.mockResolvedValueOnce(Response.json([item], { headers }));
  expect(await appsRegistry('page', item.requirement_id, env)).toEqual({ state: 'unverified' });
  send.mockRejectedValueOnce(new Error(env.APPS_SUPABASE_ANON_KEY));
  expect(await appsRegistry('page', undefined, env)).toEqual({ state: 'unverified' });
});

test('service inventory uses a private cursor, paces short pages and discards requirement IDs', async () => {
  const config = { ...env, APPS_SUPABASE_SERVICE_KEY: `sb_secret_${randomBytes(32).toString('hex')}` };
  const [a,b] = [randomUUID(), randomUUID()].sort().map(id => row(id));
  const wait = jest.fn(async () => {});
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json([a], { headers }))
    .mockResolvedValueOnce(Response.json([b], { headers }))
    .mockResolvedValueOnce(Response.json([], { headers: { ...headers, 'Content-Range': '*/*' } }));
  expect(await activeSchemaInventory(config,wait)).toEqual({ state: 'inventory', schemas: [a.schema,b.schema] });
  expect(send).toHaveBeenCalledTimes(3);
  expect(wait).toHaveBeenCalledTimes(2);
  expect(new URL(String(send.mock.calls[1][0])).searchParams.get('requirement_id')).toBe(`gt.${a.requirement_id}`);
});

test('no partial inventory after throttle or an empty first page', async () => {
  const config = { ...env, APPS_SUPABASE_SERVICE_KEY: `sb_secret_${randomBytes(32).toString('hex')}` };
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json([row()], { headers }))
    .mockResolvedValueOnce(new Response(null, { headers, status: 429 }))
    .mockResolvedValueOnce(Response.json([], { headers: { ...headers, 'Content-Range': '*/*' } }));
  for (let i = 0; i < 2; i++) expect(await activeSchemaInventory(config, async () => {})).toEqual({ state: 'stopped' });
  expect(send).toHaveBeenCalledTimes(3);
});