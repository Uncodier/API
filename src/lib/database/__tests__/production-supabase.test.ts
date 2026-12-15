import { FIRST_PARTY_HOST, FIRST_PARTY_PROJECT_REF } from '../first-party-realm';
import { checkProductionSupabase } from '../../../../scripts/check-production-supabase.cjs';

const origin = `https://${FIRST_PARTY_HOST}`;
const hosted = `https://${FIRST_PARTY_PROJECT_REF}.supabase.co`;

test.each(['VERCEL_ENV', 'VERCEL_TARGET_ENV'])('%s production blocks frozen public and server origin drift', marker => {
  const base = { [marker]: 'production', NEXT_PUBLIC_SUPABASE_URL: origin };
  expect(() => checkProductionSupabase(base)).not.toThrow();
  expect(() => checkProductionSupabase({ ...base, SUPABASE_URL: origin + '/', APPS_SUPABASE_URL: hosted })).not.toThrow();
  for (const bad of [hosted, '', origin + '.example.invalid', origin + '/.', origin + ':443', origin + '?', 'http://db.makinari.com']) {
    for (const name of ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_URL']) {
      expect(() => checkProductionSupabase({ ...base, [name]: bad })).toThrow(`Production ${name} must`);
    }
  }
  expect(() => checkProductionSupabase({ [marker]: 'production', SUPABASE_URL: origin })).toThrow('NEXT_PUBLIC_SUPABASE_URL');
});

test('does not hardwire preview/local installations to production', () => {
  for (const marker of ['preview', 'development', undefined]) {
    expect(() => checkProductionSupabase({ VERCEL_ENV: marker, NEXT_PUBLIC_SUPABASE_URL: hosted })).not.toThrow();
  }
});