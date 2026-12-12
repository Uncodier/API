import { createClient } from '@supabase/supabase-js';
import { assertAppsPublicKey } from '@/lib/database/apps-public-key';

/** Send-now reads and writes visible rows as the same bearer the route verifies. */
export function assistantUserDatabase(request: Request) {
  const auth = request.headers.get('authorization');
  if (!auth?.startsWith('Bearer ') || request.headers.has('x-api-key')) throw new Error('User session required');
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) throw new Error('User database unavailable');
  assertAppsPublicKey(anon);
  return createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: auth }, fetch: (target, options) => fetch(target, { ...options, redirect: 'error', cache: 'no-store' }) } });
}