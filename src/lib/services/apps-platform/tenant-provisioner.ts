/**
 * Tenant provisioner for the Apps Supabase project (schema-per-tenant model).
 *
 * Responsibilities:
 *   - `ensureTenant(requirement)`  → idempotent: row in `public.apps_tenants`,
 *     create schema `app_<requirementId>`, apply baseline migration, provision
 *     private Storage when available, then mint the tenant JWT for the sandbox.
 *   - `destroyTenant(requirement)` → drops the schema, deletes the row,
 *     revokes JWTs (cascade).
 *   - `bootstrapAuthForTenant(requirement, provider)` → ensures the auth
 *     adapter (Supabase Auth or Auth0) is configured.
 *
 * Notes:
 *   - Registry creation and schema bootstrap are one atomic
 *     `apps_ensure_tenant` RPC. Tenant-authored migrations use the
 *     constrained `apps_apply_migration` RPC.
 *   - Database provisioning is serialized per requirement and committed atomically.
 *     Storage uses a retryable API operation after SQL authorization preflight;
 *     it is not part of the database transaction.
 */
import { getAppsAdminClient, issueTenantJWT } from '@/lib/database/apps-supabase';
import { syncPostgrestSchemas } from './postgrest-config';
import { parseTenantCapabilities, type TenantCapabilities } from './tenant-capabilities';
import { ensureTenantStorage, TenantStorageError } from './tenant-storage';

export type AppsAuthProvider = 'supabase' | 'auth0';

export interface EnsureTenantInput {
  requirement_id: string;
  user_id: string;
  site_id: string;
  /** Defaults to 'supabase'. */
  auth_provider?: AppsAuthProvider;
}

export interface EnsureTenantResult {
  tenant_id: string;
  schema: string;
  bucket: string;
  jwt: string;
  jwt_expires_at: string;
  auth_provider: AppsAuthProvider;
  created: boolean;
  capabilities: TenantCapabilities;
}

function ownerRoleForSchema(schema: string): string {
  return `app_owner_${schema.slice(4)}`;
}

async function execSql(sql: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const client = getAppsAdminClient();
    const { error } = await client.rpc('apps_exec_sql', { sql });
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function ensureTenant(input: EnsureTenantInput): Promise<EnsureTenantResult> {
  const { requirement_id, user_id, site_id, auth_provider = 'supabase' } = input;
  const client = getAppsAdminClient();
  const candidateTenantId =
    (globalThis.crypto?.randomUUID?.() ?? requirement_id) as string;
  const { data: tenant, error: tenantError } = await client.rpc(
    'apps_ensure_tenant',
    {
      p_requirement_id: requirement_id,
      p_candidate_tenant_id: candidateTenantId,
      p_user_id: user_id,
      p_site_id: site_id,
      p_auth_provider: auth_provider,
    },
  );
  if (tenantError) {
    throw new Error(
      `tenant-provisioner: atomic provisioning failed: ${tenantError.message}`,
    );
  }
  if (!tenant || typeof tenant !== 'object') {
    throw new Error(
      'tenant-provisioner: atomic provisioning returned no receipt.',
    );
  }
  const tenantId = tenant.tenant_id;
  const resolvedSchema = tenant.schema;
  const resolvedBucket = tenant.bucket;
  const resolvedAuthProvider = tenant.auth_provider;
  const created = tenant.created === true;
  if (
    typeof tenantId !== 'string' ||
    typeof resolvedSchema !== 'string' ||
    !/^app_[a-f0-9]{24}$/.test(resolvedSchema) ||
    typeof resolvedBucket !== 'string' ||
    (
      resolvedAuthProvider !== 'supabase' &&
      resolvedAuthProvider !== 'auth0'
    )
  ) {
    throw new Error(
      'tenant-provisioner: atomic provisioning returned an invalid receipt.',
    );
  }
  const { data: capabilityReceipt, error: capabilityError } = await client.rpc('apps_ensure_tenant_capabilities', {
    p_requirement_id: requirement_id, p_expected_tenant_id: tenantId,
  });
  if (capabilityError) {
    throw new Error(`tenant-provisioner: capability provisioning failed (${capabilityError.code || 'unknown'}). Deploy the tenant capabilities migration first.`);
  }
  let capabilities = parseTenantCapabilities(capabilityReceipt, {
    requirementId: requirement_id, tenantId, schema: resolvedSchema, bucket: resolvedBucket,
  });
  // Existing tenant bootstrap preserves its original registry subject. Never mint
  // a backend token from a different invoking user's id while claiming capability.
  const { data: binding, error: bindingError } = await client.from('apps_tenants')
    .select('tenant_id, schema, user_id, site_id, status')
    .eq('requirement_id', requirement_id).maybeSingle();
  if (bindingError || binding?.tenant_id !== tenantId || binding?.schema !== resolvedSchema ||
      binding?.user_id !== user_id || binding?.site_id !== site_id || binding?.status !== 'active') {
    throw new Error('tenant-provisioner: caller and tenant backend identity binding do not match.');
  }
  let storageReady = false;
  try {
    await ensureTenantStorage({
      requirementId: requirement_id, tenantId, schema: resolvedSchema,
      bucket: resolvedBucket, userId: user_id, siteId: site_id,
    }, client);
    storageReady = true;
  } catch (error) {
    // Storage is optional capacity. Do not stop unrelated DB/Auth work during
    // rollout, policy remediation or an outage; never advertise an unsafe bucket.
    console.warn('[tenant-provisioner] Storage unavailable', {
      requirement_id, code: error instanceof TenantStorageError ? error.code : 'provisioning_failed',
    });
    capabilities.storage = { available: false, bucket: null };
  }
  if (storageReady) {
    const { data: freshReceipt, error: refreshError } = await client.rpc('apps_get_tenant_capabilities', {
      p_requirement_id: requirement_id, p_expected_tenant_id: tenantId,
    });
    if (refreshError) {
      console.warn('[tenant-provisioner] Storage unavailable', { requirement_id, code: 'capability_refresh_failed' });
      capabilities.storage = { available: false, bucket: null };
    } else {
      // Malformed or mismatched identity metadata remains a hard DB boundary error.
      capabilities = parseTenantCapabilities(freshReceipt, {
        requirementId: requirement_id, tenantId, schema: resolvedSchema, bucket: resolvedBucket,
      });
    }
  }
  const syncResult = await syncPostgrestSchemas({ schema: resolvedSchema, tenantId, state: 'present' });
  if (!syncResult.ok) {
    throw new Error(
      `tenant-provisioner: failed to sync schemas: ${syncResult.error}`,
    );
  }
  const exposeSql = `
    notify pgrst, 'reload config';
    notify pgrst, 'reload schema';
  `;
  const exposeResult = await execSql(exposeSql);
  if (!exposeResult.ok) {
    throw new Error(
      `tenant-provisioner: failed to reload PostgREST: ${exposeResult.error}`,
    );
  }

  const { token, expires_at } = await issueTenantJWT({
    tenant_id: tenantId,
    schema: resolvedSchema,
    user_id: binding.user_id,
  });

  return {
    tenant_id: tenantId,
    schema: resolvedSchema,
    bucket: resolvedBucket,
    jwt: token,
    jwt_expires_at: expires_at,
    auth_provider: resolvedAuthProvider,
    created,
    capabilities,
  };
}

export async function destroyTenant(requirement_id: string): Promise<{ ok: boolean; error?: string }> {
  const client = getAppsAdminClient();
  const { data: row, error: registryError } = await client
    .from('apps_tenants')
    .select('tenant_id, schema')
    .eq('requirement_id', requirement_id)
    .maybeSingle();
  if (registryError) return { ok: false, error: 'Could not verify the Apps tenant registry.' };
  if (!row) return { ok: true };
  if (
    typeof row.schema !== 'string' ||
    !/^app_[a-f0-9]{24}$/.test(row.schema)
  ) {
    return { ok: false, error: 'Tenant registry contains an invalid schema.' };
  }
  const ownerRole = ownerRoleForSchema(row.schema);

  const drop = await execSql(`
    drop schema if exists "${row.schema}" cascade;
    do $cleanup$
    begin
      if exists (
        select 1 from pg_catalog.pg_roles where rolname = '${ownerRole}'
      ) then
        execute 'drop owned by "${ownerRole}"';
        execute 'drop role "${ownerRole}"';
      end if;
    end
    $cleanup$;
  `);
  if (!drop.ok) return { ok: false, error: drop.error };

  // Update exposed schemas after dropping
  const syncResult = await syncPostgrestSchemas({ schema: row.schema, tenantId: row.tenant_id, state: 'removed' });
  if (!syncResult.ok) {
    // Keep the registry evidence so an operator can reconcile the exposure and retry cleanup.
    return syncResult;
  }
  const reloaded = await execSql(`
    notify pgrst, 'reload config';
    notify pgrst, 'reload schema';
  `);
  if (!reloaded.ok) return reloaded;

  const { error } = await client.from('apps_tenants').delete().eq('requirement_id', requirement_id);
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

export async function bootstrapAuthForTenant(
  requirement_id: string,
  provider: AppsAuthProvider,
): Promise<{ ok: boolean; instructions?: string; error?: string }> {
  const client = getAppsAdminClient();
  const { error } = await client
    .from('apps_tenants')
    .update({ auth_provider: provider, updated_at: new Date().toISOString() })
    .eq('requirement_id', requirement_id);
  if (error) return { ok: false, error: error.message };

  if (provider === 'supabase') {
    return {
      ok: true,
      instructions:
        'Supabase Auth is the default. Ensure that upon sign-up, the user is immediately synchronized to the current tenant schema users table.',
    };
  }
  return {
    ok: true,
    instructions:
      'Auth0 selected. Configure the Auth0 tenant via dashboard and set APPS_AUTH_PROVIDER=auth0 + AUTH0_* secrets in the sandbox env.',
  };
}
