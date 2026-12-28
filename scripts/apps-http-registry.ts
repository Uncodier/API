/** Operator-only Apps inventory. No automatic fallback between credential classes. */
import { assertAppsPublicKey } from '../src/lib/database/apps-public-key';

const project = 'faxxouxekfwxvexoitxv';
const origin = `https://${project}.supabase.co`;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pageSize = 10;
const byteLimit = 16384;

type Metadata = { requirement_id: string; schema: string };
type Result =
  | { state: 'denied' | 'throttled' | 'unverified' | 'head_only' | 'empty_visible_page' }
  | { state: 'visible_page'; rows: Metadata[]; cursor: string };

type Access = 'public' | 'service';

function registryHeaders(env: NodeJS.ProcessEnv, access: Access): Record<string, string> {
  if (access !== 'public' && access !== 'service') throw new Error('Invalid access');
  const key = access === 'service' ? env.APPS_SUPABASE_SERVICE_KEY : env.APPS_SUPABASE_ANON_KEY;
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || ![origin, origin + '/'].includes(env.APPS_SUPABASE_URL ?? '') || !key || key.length > 4096) {
    throw new Error('Invalid Apps configuration');
  }
  if (access === 'public') assertAppsPublicKey(key);
  const headers: Record<string, string> = {
    apikey: key, Accept: 'application/json', 'Accept-Profile': 'public', 'Accept-Encoding': 'identity',
  };
  if (access === 'service' ? /^sb_secret_[A-Za-z0-9_-]+$/.test(key) : /^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) {
    return headers;
  }
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) throw new Error('Wrong key class');
  const claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'));
  if (claims.ref !== project || claims.role !== (access === 'service' ? 'service_role' : 'anon') || claims.sub !== undefined) {
    throw new Error('Wrong Apps identity');
  }
  headers.Authorization = `Bearer ${key}`;
  return headers;
}

async function boundedPage(response: Response): Promise<unknown> {
  const length = response.headers.get('content-length');
  if (!response.body || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '') ||
      (response.headers.get('content-encoding') ?? 'identity') !== 'identity' ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > byteLimit))) {
    throw new Error('Invalid response');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.length;
      if (bytes > byteLimit) throw new Error('Response limit');
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (length !== null && Number(length) !== bytes) throw new Error('Incomplete page');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

/** One request per call, no OFFSET, count, discovery, retry, Storage, Auth admin or RPC. */
export async function appsRegistry(
  mode: 'head' | 'page', after?: string, env: NodeJS.ProcessEnv = process.env, access: Access = 'public',
): Promise<Result> {
  let response: Response | undefined;
  try {
    if ((mode !== 'page' && mode !== 'head') ||
        (after !== undefined && (mode !== 'page' || after.length !== 36 || !uuid.test(after)))) {
      return { state: 'unverified' };
    }
    const url = new URL('/rest/v1/apps_tenants', origin);
    if (mode === 'head') {
      url.search = 'select=schema&limit=0';
    } else {
      url.search = `select=requirement_id,schema&status=eq.active&order=requirement_id.asc&limit=${pageSize}`;
      if (after) url.searchParams.set('requirement_id', `gt.${after}`);
    }
    response = await fetch(url, {
      method: mode === 'head' ? 'HEAD' : 'GET', headers: registryHeaders(env, access),
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(5000),
    });
    if (response.redirected || response.headers.get('sb-project-ref') !== project) return { state: 'unverified' };
    if (response.status === 401 || response.status === 403) return { state: 'denied' };
    if (response.status === 429) return { state: 'throttled' };
    if (response.status !== 200) return { state: 'unverified' };
    if (mode === 'head') return { state: 'head_only' };
    const rows = await boundedPage(response);
    if (!Array.isArray(rows) || rows.length > pageSize) return { state: 'unverified' };
    if (rows.length === 0) return { state: response.headers.get('content-range') === '*/*' ? 'empty_visible_page' : 'unverified' };
    if (response.headers.get('content-range') !== `0-${rows.length - 1}/*`) return { state: 'unverified' };
    let cursor = after ?? '';
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row || Object.keys(row).sort().join(',') !== 'requirement_id,schema' ||
          typeof row.requirement_id !== 'string' || row.requirement_id.length !== 36 || !uuid.test(row.requirement_id) ||
          row.requirement_id <= cursor || row.schema !== `app_${row.requirement_id.replaceAll('-', '').slice(0, 24)}` ||
          seen.has(row.schema)) return { state: 'unverified' };
      seen.add(row.schema);
      cursor = row.requirement_id;
    }
    return { state: 'visible_page', rows, cursor };
  } catch {
    return { state: 'unverified' };
  } finally {
    await response?.body?.cancel().catch(() => undefined);
  }
}

/** One bounded projection, never a whole product or a tenant-supplied relation. */
export async function firstProductProjection(env: NodeJS.ProcessEnv = process.env): Promise<Buffer> {
  let response: Response | undefined;
  try {
    response = await fetch(`${origin}/rest/v1/products?select=id,name&order=id.asc&limit=${pageSize}`, {
      method: 'GET', headers: registryHeaders(env, 'service'), redirect: 'error', cache: 'no-store',
      credentials: 'omit', signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200 || response.redirected || response.headers.get('sb-project-ref') !== project ||
        response.headers.get('content-profile') !== 'public') throw new Error();
    const rows = await boundedPage(response);
    if (!Array.isArray(rows) || !rows.length || rows.length > pageSize ||
        response.headers.get('content-range') !== `0-${rows.length-1}/*`) throw new Error();
    let cursor = '';
    const projected = rows.map(row => {
      if (!row || Object.keys(row).sort().join(',') !== 'id,name' || typeof row.id !== 'string' ||
          row.id.length !== 36 || !uuid.test(row.id) || row.id <= cursor || typeof row.name !== 'string' ||
          !row.name.length || Buffer.byteLength(row.name) > 512 || Buffer.from(row.name).toString() !== row.name) throw new Error();
      cursor = row.id;
      return { id: row.id, name: row.name };
    });
    const bytes = Buffer.from(JSON.stringify(projected));
    if (bytes.length > 8192) throw new Error();
    return bytes;
  } catch {
    throw new Error('Apps product projection not verified');
  } finally {
    await response?.body?.cancel().catch(() => undefined);
  }
}

const productFields = 'id,name,description,price::text,created_at,image_url';

const productPageSize = 5;

/** Content-Range is relative to the remaining UUID range, not the whole table. */
async function productPage(env: NodeJS.ProcessEnv, after: string, remaining?: number) {
  const headers = registryHeaders(env, 'service');
  headers.Prefer = 'count=exact';
  const seek = after ? `&id=gt.${after}` : '';
  const response = await fetch(`${origin}/rest/v1/products?select=${productFields}&order=id.asc&limit=${productPageSize}${seek}`, {
    method: 'GET', headers, redirect: 'error', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(1500),
  });
  try {
    if (![200, 206].includes(response.status) || response.redirected || response.headers.get('sb-project-ref') !== project ||
        response.headers.get('content-profile') !== 'public') throw new Error();
    const rows = await boundedPage(response);
    const range = /^0-([0-4])\/([1-9]|1[0-9]|20)$/.exec(response.headers.get('content-range') ?? '');
    if (!range) throw new Error();
    const total = Number(range[2]);
    if (!Array.isArray(rows) || rows.length !== Math.min(total, productPageSize) || Number(range[1]) !== rows.length - 1 ||
        (remaining !== undefined && total !== remaining) || response.status !== (total > rows.length ? 206 : 200)) throw new Error();
    let previous = after;
    const text = (value: unknown, max: number) => typeof value === 'string' && !value.includes('\0') &&
      Buffer.byteLength(value) <= max && Buffer.from(value).toString() === value;
    const ordered = rows.map(row => {
      if (!row || Object.keys(row).sort().join(',') !== 'created_at,description,id,image_url,name,price') throw new Error();
      const { created_at, description, id, image_url, name, price } = row;
      if (typeof id !== 'string' || id.length !== 36 || !uuid.test(id) || id <= previous || !text(name, 512) || !name ||
          (description !== null && !text(description, 4096)) || (image_url !== null && !text(image_url, 2048)) ||
          !text(price, 128) || !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(price) ||
          !text(created_at, 40) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(created_at) ||
          !Number.isFinite(Date.parse(created_at))) throw new Error();
      previous = id;
      return { created_at, description, id, image_url, name, price };
    });
    return { ordered, previous, remaining: total - ordered.length };
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}

async function completeProducts(env: NodeJS.ProcessEnv): Promise<Buffer> {
  const result: unknown[] = [];
  let cursor = '';
  let remaining: number | undefined;
  for (let i = 0; i < 4; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve, 250));
    const page = await productPage(env, cursor, remaining);
    result.push(...page.ordered);
    const bytes = Buffer.from(JSON.stringify(result));
    if (bytes.length > 8192) throw new Error();
    if (!page.remaining) return bytes;
    cursor = page.previous;
    remaining = page.remaining;
  }
  throw new Error();
}

/** Explicit operator only. Two bounded observations; neither empty nor partial visibility authorizes removal. */
export async function stableProducts(
  env: NodeJS.ProcessEnv = process.env,
  wait: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 1000)),
): Promise<Buffer> {
  try {
    const first = await completeProducts(env);
    await wait();
    if (!first.equals(await completeProducts(env))) throw new Error();
    return first;
  } catch {
    throw new Error('Apps product reconciliation stopped');
  }
}

/** Bounded active schema inventory, never a database snapshot. No row contents or keys in the return value. */
export async function activeSchemaInventory(
  env: NodeJS.ProcessEnv = process.env,
  wait: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 1000)),
): Promise<{ state: 'inventory'; schemas: string[] } | { state: 'stopped' }> {
  let cursor: string | undefined;
  const schemas = new Set<string>();
  for (let page = 0; page < 25; page++) {
    if (page) await wait();
    const result = await appsRegistry('page', cursor, env, 'service');
    if (result.state === 'empty_visible_page' && schemas.size) {
      return { state: 'inventory', schemas: [...schemas].sort() };
    }
    if (result.state !== 'visible_page') break;
    for (const { schema } of result.rows) {
      if (schemas.has(schema)) return { state: 'stopped' };
      schemas.add(schema);
    }
    cursor = result.cursor;
  }
  return { state: 'stopped' };
}