// Identity is durable; neither an endpoint nor a connector's project selection is an issuer.
// exchange_visitor_identity_token and existing lead mappings use this exact namespace.
export const FIRST_PARTY_PROJECT_REF = 'rnjgeloamtszdjplmqxy';
export const FIRST_PARTY_ISSUER = `supabase:${FIRST_PARTY_PROJECT_REF}`;
export const FIRST_PARTY_HOST = 'db.makinari.com';

const firstPartyOrigins = new Set([`https://${FIRST_PARTY_HOST}`, `https://${FIRST_PARTY_PROJECT_REF}.supabase.co`]);

/** Only these two operator-owned origins may receive a first-party user bearer. No URL normalization. */
export function firstPartyAuthOrigin(): string | null {
  const configured = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
  const origin = configured?.endsWith('/') ? configured.slice(0, -1) : configured;
  return origin && firstPartyOrigins.has(origin) ? origin : null;
}