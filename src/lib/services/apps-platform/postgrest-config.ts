import { getAppsAdminConnection } from '@/lib/database/apps-supabase';

type SchemaChange = { schema: string; tenantId: string; state: 'present' | 'removed' };
type SyncResult = { ok: true } | { ok: false; error: string };

const validSchema = (v: unknown): v is string => typeof v === 'string' && v.length === 28 && /^app_[a-f0-9]{24}$/.test(v);
const fail = (error: string): SyncResult => ({ ok: false, error });

/** Receives an already verified tenant registry schema, never a request-supplied URL or ref. */
export async function syncPostgrestSchemas(change: SchemaChange): Promise<SyncResult> {
  if (!validSchema(change.schema) || typeof change.tenantId !== 'string' || change.tenantId.length !== 36 ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(change.tenantId)) return fail('Invalid Apps tenant receipt.');
  try {
    const mode = process.env.APPS_POSTGREST_SCHEMA_MODE ?? 'hosted';
    if (mode !== 'operator' && mode !== 'hosted') return fail('Invalid APPS_POSTGREST_SCHEMA_MODE.');
    const { client, url } = getAppsAdminConnection();
    if (mode === 'operator') {
      // The operator updates the schema list outside this API. Verify the selected profile
      // through the same Apps endpoint rather than trusting a flag or issuing a management PATCH.
      const result = await client.schema(change.schema).from('_meta').select('tenant_id:value->>tenant_id')
        .eq('key', 'provisioned').abortSignal(AbortSignal.timeout(5_000)).single();
      if (change.state === 'removed') {
        return result.status === 406 && result.error?.code === 'PGRST106'
          ? { ok: true } : fail('Dropped Apps schema is not confirmed unexposed.');
      }
      return result.status === 200 && !result.error && result.data?.tenant_id === change.tenantId
        ? { ok: true } : fail('Tenant schema is not confirmed exposed in Apps PostgREST.');
    }
    const match = /^https:\/\/([a-z]{20})\.supabase\.co\/?$/.exec(url);
    if (!match || match[0] !== url) return fail('Hosted management requires a canonical hosted Apps origin.');
    const token = process.env.SUPABASE_ACCESS_TOKEN;
    if (!token) return fail('SUPABASE_ACCESS_TOKEN is not set.');

    // Do not replace the exposed list with a silently truncated PostgREST page.
    const { data, error, count } = await client.from('apps_tenants').select('schema', { count: 'exact' });
    if (error || !Array.isArray(data) || count !== data.length || data.some(row => !validSchema(row.schema))) {
      return fail('Could not verify the complete Apps tenant schema list.');
    }
    const schemas = new Set(data.map(row => row.schema));
    if (change.state === 'removed') schemas.delete(change.schema);
    else if (!schemas.has(change.schema)) return fail('Tenant schema is not in the Apps registry.');

    const res = await fetch(`https://api.supabase.com/v1/projects/${match[1]}/postgrest`, {
      method: 'PATCH', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ db_schema: ['public', 'graphql_public', 'storage', ...schemas].join(',') }),
    });
    return res.ok ? { ok: true } : fail(`Hosted PostgREST configuration failed (${res.status}).`);
  } catch {
    return fail('Apps PostgREST schema verification or configuration failed.');
  }
}