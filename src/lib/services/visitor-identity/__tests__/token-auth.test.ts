import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
const mockSingle = jest.fn();
const mockDecrypt = jest.fn();
const mockGetUser = jest.fn();
const mockProof = jest.fn();
const mockQuery: any = { select: jest.fn(() => mockQuery), eq: jest.fn(() => mockQuery), maybeSingle: mockSingle };
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(() => mockQuery) } }));
jest.mock('@/lib/services/api-keys/api-key-crypto', () => ({ decryptApiKey: (...args: unknown[]) => mockDecrypt(...args) }));
jest.mock('@/lib/security/visitor-session-token', () => ({ verifiedVisitorSessionClaims: (...args: unknown[]) => mockProof(...args) }));
jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn(() => ({ auth: { getUser: mockGetUser } })) }));
import { authenticateFirstPartyUser, authenticateIdentityIssuer, requireIdentitySession } from '../token-auth';
import { FIRST_PARTY_ISSUER, SUPPORT_SITE_ID } from '../token-crypto';
import { FIRST_PARTY_PROJECT_REF } from '@/lib/database/first-party-realm';
import { createClient } from '@supabase/supabase-js';

const key = randomBytes(32).toString('hex');
const stable = 'https://db.makinari.com';
const historical = `https://${FIRST_PARTY_PROJECT_REF}.supabase.co`;
const token = randomBytes(32).toString('hex');
const originalEnv = process.env;
const keyVersion = '77777777-7777-4777-8777-777777777777';
const keyRow = { id: 'key-id', key_hash: 'encrypted', site_id: SUPPORT_SITE_ID, scopes: ['identity:issue'], status: 'active', expires_at: '2099-01-01', identity_token_version: keyVersion };
const request = (headers: Record<string, string>) => new Request('http://localhost/api', { headers });

describe('identity issuance independent authentication', () => {
  beforeEach(() => {
    process.env = { ...originalEnv, SUPABASE_URL: stable };
    jest.clearAllMocks();
    mockSingle.mockResolvedValue({ data: keyRow, error: null });
    mockDecrypt.mockResolvedValue(key);
    mockProof.mockResolvedValue({ visitorId: 'visitor' });
    mockGetUser.mockResolvedValue({ data: { user: { id: 'user', role: 'authenticated' } }, error: null });
  });
  afterEach(() => { process.env = originalEnv; jest.restoreAllMocks(); });

  it('requires exact encrypted key match and explicit scoped DB identity:issue permission', async () => {
    await expect(authenticateIdentityIssuer(request({ 'x-api-key': key }))).resolves.toEqual({ siteId: SUPPORT_SITE_ID, issuer: `integration:${SUPPORT_SITE_ID}`, keyId: 'key-id', keyFingerprint: createHash('sha256').update('encrypted').digest('hex'), keyVersion });
    expect(mockQuery.eq).toHaveBeenCalledWith('lookup_hash', createHash('sha256').update(key).digest('hex'));
    expect(mockDecrypt).toHaveBeenCalledWith('encrypted');
  });

  it.each([
    { site_id: null }, { scopes: ['*'] }, { scopes: ['read', 'write'] },
    { status: 'revoked' }, { expires_at: 'invalid' }, { expires_at: '2000-01-01' },
  ])('rejects issuer shortcuts %j', overrides => {
    mockSingle.mockResolvedValue({ data: { ...keyRow, ...overrides }, error: null });
    return expect(authenticateIdentityIssuer(request({ 'x-api-key': key, 'x-api-key-data': '{"isService":true}' }))).rejects.toThrow();
  });

  it.each<Record<string, string>>([{ origin: 'https://example.com' }, { authorization: 'Bearer secret' }, { 'sec-fetch-site': 'same-origin' }])('is S2S only %j', extra => {
    return expect(authenticateIdentityIssuer(request({ 'x-api-key': key, ...extra }))).rejects.toThrow();
  });

  it('rejects forged key lookup collision/decryption mismatch', async () => {
    mockDecrypt.mockResolvedValue('different');
    await expect(authenticateIdentityIssuer(request({ 'x-api-key': key }))).rejects.toThrow('invalid');
  });

  it.each([null, undefined, '', 'invalid-version'])('fails closed without a database-controlled credential version', async version => {
    mockSingle.mockResolvedValue({ data: { ...keyRow, identity_token_version: version }, error: null });
    await expect(authenticateIdentityIssuer(request({ 'x-api-key': key }))).rejects.toMatchObject({ status: 503 });
  });

  it.each([stable, historical])('uses only a pinned endpoint for getUser: %s', async origin => {
    process.env.SUPABASE_URL = origin + '/';
    await expect(authenticateFirstPartyUser(request({ authorization: `Bearer ${token}`, 'x-auth-user-id': 'forged',
      'x-forwarded-host': 'foreign.example.invalid' }))).resolves.toMatchObject({ id: 'user' });
    expect(mockGetUser).toHaveBeenCalledWith(token);
    expect(createClient).toHaveBeenCalledWith(origin, expect.any(String), expect.any(Object));
    const transport = jest.mocked(createClient).mock.calls[0][2]?.global?.fetch;
    const http = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
    await transport!(origin + '/auth/v1/user', { redirect: 'follow' });
    expect(http).toHaveBeenCalledWith(origin + '/auth/v1/user', { redirect: 'error', cache: 'no-store' });
  });

  it.each(['', 'http://db.makinari.com', `${stable}:443`, stable + '/.', stable + '#', stable + '?',
    stable + '.example.invalid', 'https://db.makinari.com@other.invalid', 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co'])
  ('does not send the bearer for an unsupported configured origin (%s)', async bad => {
    process.env.SUPABASE_URL = bad;
    process.env.NEXT_PUBLIC_SUPABASE_URL = stable; // A bad explicit override is not an invitation to fall back.
    await expect(authenticateFirstPartyUser(request({ authorization: `Bearer ${token}` }))).rejects.toMatchObject({ status: 503 });
    expect(createClient).not.toHaveBeenCalled();
  });

  it('uses an explicitly configured public origin only if the server override is absent', async () => {
    delete process.env.SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_URL = stable;
    await authenticateFirstPartyUser(request({ authorization: `Bearer ${token}` }));
    expect(createClient).toHaveBeenCalledWith(stable, expect.any(String), expect.any(Object));
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    await expect(authenticateFirstPartyUser(request({ authorization: `Bearer ${token}` }))).rejects.toMatchObject({ status: 503 });
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it('preserves the SQL exchange namespace and support site across transport changes', () => {
    const sql = readFileSync('supabase/migrations/20260929210000_visitor_identity_tokens.sql', 'utf8');
    expect(sql).toContain(`p_issuer = '${FIRST_PARTY_ISSUER}'\n        and p_site_id = '${SUPPORT_SITE_ID}'::uuid`);
  });

  it.each([null, { id: 'anonymous', role: 'authenticated', is_anonymous: true }, { id: 'service', role: 'service_role' }])('rejects invalid first-party principal', async user => {
    mockGetUser.mockResolvedValue({ data: { user }, error: null });
    await expect(authenticateFirstPartyUser(request({ authorization: `Bearer ${'x'.repeat(40)}` }))).rejects.toThrow();
  });

  it('never substitutes generic authenticated site access for visitor proof', async () => {
    await expect(requireIdentitySession(request({ 'x-auth-validated': 'true', 'x-api-key-data': '{"isService":true}' }), SUPPORT_SITE_ID, 'session')).rejects.toThrow('proof');
    expect(mockSingle).not.toHaveBeenCalled();
  });

  it('binds visitor proof to both site/session and the active canonical visitor row', async () => {
    mockSingle.mockResolvedValue({ data: { is_active: true, visitor_id: 'visitor', lead_id: null }, error: null });
    await requireIdentitySession(request({ 'x-visitor-session-token': 'proof' }), SUPPORT_SITE_ID, 'session');
    expect(mockProof).toHaveBeenCalledWith('proof', { siteId: SUPPORT_SITE_ID, sessionId: 'session' });
    expect(mockQuery.eq).toHaveBeenCalledWith('visitor_id', 'visitor');
  });
});