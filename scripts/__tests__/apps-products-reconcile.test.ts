import { afterEach, expect, jest, test } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { stableProducts } from '../apps-http-registry';

const project = 'faxxouxekfwxvexoitxv';
const origin = `https://${project}.supabase.co`;
const env = {
  NODE_ENV: 'test' as const, APPS_SUPABASE_URL: origin,
  APPS_SUPABASE_SERVICE_KEY: `sb_secret_${randomBytes(32).toString('hex')}`,
};
const row = {
  id: randomUUID(), name: 'café', price: '999999999999999999.00100',
  created_at: '2026-12-22T00:00:00.123456+00:00', description: null, image_url: null,
};
const page = (rows: unknown[] = [row], overrides = {}, status = 200) => Response.json(rows, { status, headers: {
  'sb-project-ref': project, 'content-profile': 'public', 'content-range': `0-${rows.length - 1}/${rows.length}`, ...overrides,
} });
const wait = async () => undefined;
afterEach(() => { jest.restoreAllMocks(); });

test('two matching complete reads preserve numeric and timestamp precision without exposing additional fields', async () => {
  const send = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(page()).mockResolvedValueOnce(page());
  const result = await stableProducts(env, wait);
  expect(JSON.parse(result.toString())).toEqual([row]);
  expect(Object.keys(JSON.parse(result.toString())[0])).toEqual(Object.keys(row).sort());
  expect(send).toHaveBeenCalledTimes(2);
  for (const [url, init] of send.mock.calls) {
    expect(url).toBe(`${origin}/rest/v1/products?select=id,name,description,price::text,created_at,image_url&order=id.asc&limit=5`);
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit' });
    expect(new Headers(init?.headers).get('prefer')).toBe('count=exact');
  }
});

test('reads five at a time by UUID and returns only two matching complete passes', async () => {
  const rows = Array.from({length: 13}, () => randomUUID()).sort().map(id => ({...row, id}));
  const send = jest.spyOn(globalThis, 'fetch');
  for (let pass = 0; pass < 2; pass++) {
    send.mockResolvedValueOnce(page(rows.slice(0, 5), {'content-range':'0-4/13'}, 206))
      .mockResolvedValueOnce(page(rows.slice(5, 10), {'content-range':'0-4/8'}, 206))
      .mockResolvedValueOnce(page(rows.slice(10)));
  }
  expect(JSON.parse((await stableProducts(env, wait)).toString())).toEqual(rows);
  expect(send).toHaveBeenCalledTimes(6);
  for (const start of [0, 3]) {
    expect(String(send.mock.calls[start][0])).toMatch(/limit=5$/);
    expect(String(send.mock.calls[start+1][0])).toContain(`&id=gt.${rows[4].id}`);
    expect(String(send.mock.calls[start+2][0])).toContain(`&id=gt.${rows[9].id}`);
  }
});

test('stops on a repeated boundary or a drifting remaining count', async () => {
  const rows = Array.from({length: 7}, () => randomUUID()).sort().map(id => ({...row, id}));
  const send = jest.spyOn(globalThis, 'fetch');
  for (const tail of [[rows[4]], rows.slice(5)]) {
    send.mockClear().mockResolvedValueOnce(page(rows.slice(0,5), {'content-range':'0-4/6'}, 206))
      .mockResolvedValueOnce(page(tail));
    await expect(stableProducts(env, wait)).rejects.toThrow('Apps product reconciliation stopped');
    expect(send).toHaveBeenCalledTimes(2);
  }
});

test('never retries or accepts a changing, partial, empty, malformed or out-of-scope observation', async () => {
  const send = jest.spyOn(globalThis, 'fetch');
  for (const reply of [page([], { 'content-range': '*/0' }), page([row], { 'content-range': '0-0/2' }, 206),
    page([row], { 'content-range': '0-0/2' }), page([row], { 'content-range': '0-0/*' }), page([row], {}, 429),
    page([row], { 'content-profile': 'other' }), page([row], { 'sb-project-ref': 'other' }), page([row, row]),
    page([{ ...row, price: 1 }]), page([{ ...row, name: 'changed' }]), page([{ ...row, email: 'unexpected' }]),
    page([{ ...row, description: 'x'.repeat(4097) }])]) {
    send.mockClear().mockResolvedValueOnce(page()).mockResolvedValueOnce(reply);
    await expect(stableProducts(env, wait)).rejects.toThrow('Apps product reconciliation stopped');
    expect(send).toHaveBeenCalledTimes(2);
  }
  send.mockClear().mockRejectedValueOnce(new Error(env.APPS_SUPABASE_SERVICE_KEY));
  await expect(stableProducts(env, wait)).rejects.toThrow(/^Apps product reconciliation stopped$/);
  expect(send).toHaveBeenCalledTimes(1);
});