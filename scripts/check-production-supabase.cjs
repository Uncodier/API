// Config-only check, not a DNS probe, identity attestation, or deployment command.
// Do not log values: even a malformed URL may contain credentials.
function checkProductionSupabase(env) {
  if (env.VERCEL_ENV !== 'production' && env.VERCEL_TARGET_ENV !== 'production') return;
  for (const name of ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_URL']) {
    if (name === 'SUPABASE_URL' && env[name] === undefined) continue; // service client inherits the public origin
    if (env[name] !== 'https://db.makinari.com' && env[name] !== 'https://db.makinari.com/') {
      throw new Error(`Production ${name} must use the stable first-party Supabase HTTPS origin.`);
    }
  }
}

module.exports = { checkProductionSupabase };