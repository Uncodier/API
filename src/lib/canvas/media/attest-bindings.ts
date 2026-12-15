import 'server-only';
import { assertAppsPublicKey } from '../../database/apps-public-key';
import { readResponseWithLimit } from '../../security/limited-response';
import type { BindingAttestation } from './binding-challenge';

function projectOrigin(value: string): string {
  const url = new URL(value);
  // Reject paths, userinfo, query, fragments, and normalization of a malformed origin.
  if (url.protocol !== 'https:' || (value !== url.origin && value !== url.origin + '/')) {
    throw new Error('Invalid attestation origin.');
  }
  return url.origin;
}

/** The verified user client supplies its configured project, not a request header or a model/DB URL.
 * No general-purpose client with the attester credential is ever constructed or returned. */
export async function attestScreenBindings(args: BindingAttestation, userProject: string, signal: AbortSignal): Promise<boolean> {
  if (process.env.CANVAS_BINDING_ATTESTATION_ENABLED !== 'true') return false;
  try {
    const origin = projectOrigin(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '');
    if (origin !== projectOrigin(userProject) || (process.env.SUPABASE_URL && origin !== projectOrigin(process.env.SUPABASE_URL))) return false;
    const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';
    assertAppsPublicKey(key);
    const token = process.env.CANVAS_SOURCE_ATTESTER_JWT;
    if (!token || token.length > 16384 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return false;
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    // Local checks can only deny. The gateway verifies the signature and SQL enforces the role and pending challenge.
    if (claims?.role !== 'canvas_source_attester' || !Number.isSafeInteger(claims.exp) || claims.exp <= Date.now() / 1000) return false;
    const response = await fetch(`${origin}/rest/v1/rpc/canvas_attest_bindings`, {
      method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      headers: { apikey: key, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(args),
    });
    if (!response.ok || response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      await response.body?.cancel();
      return false;
    }
    return JSON.parse((await readResponseWithLimit(response, 64)).toString('utf8')) === true;
  } catch { return false; } // Never surface tokens, source, bindings, or backend diagnostics.
}
