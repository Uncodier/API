import { randomBytes, randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';

const ref = 'a'.repeat(20), schema = 'app_' + 'b'.repeat(24), other = 'app_' + 'c'.repeat(24);
const origin = `https://${ref}.supabase.co`;
const tenantId = randomUUID();
const change = { schema, tenantId, state: 'present' } as const;
const registry = (rows: { schema: string }[], count: number) => Response.json(rows, {
  headers: { 'Content-Range': `0-${rows.length - 1}/${count}` },
});
const originalEnv = process.env;
let http: jest.SpiedFunction<typeof fetch>;
let syncPostgrestSchemas: typeof import('../postgrest-config').syncPostgrestSchemas;

beforeEach(async () => {
  jest.resetModules(); // Start each test with an uninitialized Apps client.
  process.env = { ...originalEnv, SUPABASE_ACCESS_TOKEN: randomBytes(32).toString('hex'),
    APPS_SUPABASE_URL: origin, APPS_SUPABASE_SERVICE_KEY: randomBytes(32).toString('hex'),
    APPS_SUPABASE_JWT_SECRET: randomBytes(32).toString('hex') };
  delete process.env.APPS_POSTGREST_SCHEMA_MODE;
  http = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected offline request'));
  ({ syncPostgrestSchemas } = await import('../postgrest-config'));
});
afterEach(() => { jest.restoreAllMocks(); process.env = originalEnv; });

test('patches only the project of the actual registry client, no redirects or endpoint overrides', async () => {
  (await import('@/lib/database/apps-supabase')).getAppsAdminClient();
  process.env.APPS_SUPABASE_URL = process.env.REPOSITORY_SUPABASE_URL = `https://${'z'.repeat(20)}.supabase.co`;
  const read = () => registry([{ schema }, { schema: other }], 2);
  http.mockResolvedValueOnce(read()).mockResolvedValueOnce(new Response());
  expect(await syncPostgrestSchemas(change)).toEqual({ ok: true });
  expect(http.mock.calls[0][0]).toBe(`${origin}/rest/v1/apps_tenants?select=schema`);
  expect(http.mock.calls[0][1]?.redirect).toBe('error');
  expect(new Headers(http.mock.calls[0][1]?.headers).get('prefer')).toBe('count=exact');
  expect(http).toHaveBeenCalledWith(`https://api.supabase.com/v1/projects/${ref}/postgrest`, expect.objectContaining({
    method: 'PATCH', redirect: 'error', body: JSON.stringify({ db_schema: `public,graphql_public,storage,${schema},${other}` }),
  }));
  http.mockResolvedValueOnce(read()).mockResolvedValueOnce(new Response());
  expect((await syncPostgrestSchemas({ ...change, state: 'removed' })).ok).toBe(true);
  expect(http.mock.calls[3][1]?.body).toBe(JSON.stringify({ db_schema: `public,graphql_public,storage,${other}` }));
});

test.each(['https://db.makinari.com', `${origin}.foreign.invalid`, `${origin}:443`, `${origin}/prefix`,
  origin + '/.', origin + '?x', `https://foreign.invalid/${origin}`, `http://${ref}.supabase.co`])
('never derives a hosted Management API target from %s', async url => {
  process.env.APPS_SUPABASE_URL = url;
  expect((await syncPostgrestSchemas(change)).ok).toBe(false);
  expect(http).not.toHaveBeenCalled();
});

test.each([{ count: 3, data: [{ schema }, { schema: other }] }, { count: 1, data: [{ schema: 'private' }] },
  { count: 1, data: [{ schema: other }] }])('does not replace the schema list with incomplete or invalid registry data', async result => {
  http.mockResolvedValueOnce(registry(result.data, result.count));
  expect((await syncPostgrestSchemas(change)).ok).toBe(false);
  expect(http).toHaveBeenCalledTimes(1);
  expect(http.mock.calls[0][1]?.method).toBe('GET');
});

test('unknown mode, missing management token and bad tenant receipts fail closed', async () => {
  delete process.env.SUPABASE_ACCESS_TOKEN;
  expect((await syncPostgrestSchemas(change)).ok).toBe(false);
  process.env.APPS_POSTGREST_SCHEMA_MODE = '';
  expect((await syncPostgrestSchemas(change)).ok).toBe(false);
  process.env.APPS_POSTGREST_SCHEMA_MODE = 'operator';
  expect((await syncPostgrestSchemas({ ...change, schema: 'private' })).ok).toBe(false);
  expect(http).not.toHaveBeenCalled();
});

test('operator mode verifies only the bound tenant profile and never sends a management request', async () => {
  process.env.APPS_SUPABASE_URL = 'https://apps.example.invalid';
  process.env.APPS_POSTGREST_SCHEMA_MODE = 'operator';
  http.mockResolvedValueOnce(Response.json({ tenant_id: tenantId }));
  expect(await syncPostgrestSchemas(change)).toEqual({ ok: true });
  for (const res of [Response.json(null), Response.json({ tenant_id: randomUUID() }), new Response(null, { status: 204 }),
    Response.json({ code: 'PGRST106' }, { status: 406 }), Response.json({ code: '42501' }, { status: 403 })]) {
    http.mockResolvedValueOnce(res);
    expect((await syncPostgrestSchemas(change)).ok).toBe(false);
  }
  http.mockResolvedValueOnce(Response.json({ tenant_id: tenantId }));
  expect((await syncPostgrestSchemas({ ...change, state: 'removed' })).ok).toBe(false);
  http.mockResolvedValueOnce(Response.json({ code: 'PGRST106' }, { status: 406 }));
  expect(await syncPostgrestSchemas({ ...change, state: 'removed' })).toEqual({ ok: true });
  for (const [input, init] of http.mock.calls) {
    const url = new URL(String(input));
    expect(url.origin + url.pathname).toBe('https://apps.example.invalid/rest/v1/_meta');
    expect(url.searchParams.get('select')).toBe('tenant_id:value->>tenant_id');
    expect(url.searchParams.get('key')).toBe('eq.provisioned');
    expect(init?.method).toBe('GET'); expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('accept-profile')).toBe(schema);
  }
});