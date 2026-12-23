import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const from: any = jest.fn();
const mockOriginBelongsToSite: any = jest.fn();
const mockGetCache: any = jest.fn();
const mockSetCache = jest.fn();
jest.mock('@/lib/security/upstash-rest', () => ({
  getCachedJson: mockGetCache, setCachedJson: mockSetCache,
}));

jest.mock('@/lib/database/supabase-client', () => ({
  supabaseAdmin: { from },
}));
jest.mock('@/lib/security/site-access', () => ({
  originBelongsToSite: mockOriginBelongsToSite,
}));

import { GET } from '../route';

const siteId = '33333333-3333-4333-8333-333333333333';

function singleResult(data: unknown, error: unknown = null) {
  const maybeSingle = (jest.fn() as any).mockResolvedValue({ data, error });
  const eq = jest.fn(() => ({ maybeSingle }));
  return { select: jest.fn(() => ({ eq })) };
}

function billingResult(result: unknown) {
  const query: any = { select: () => query, eq: () => query, order: () => query,
    limit: () => query, maybeSingle: async () => result };
  return query;
}

const requestConfig = () => GET(new Request('https://example.test') as never, { params: Promise.resolve({ siteId }) });

describe('public site tracking configuration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockOriginBelongsToSite.mockResolvedValue(true);
  });

  it('returns only normalized public settings', async () => {
    from
      .mockReturnValueOnce(singleResult({
        id: siteId,
        url: 'https://example.com',
        tracking: {
          track_visitors: true,
          enable_chat: true,
          privacy: { cookie_consent: true },
        },
      }))
      .mockReturnValueOnce(singleResult({
        channels: {
          website: {
            enable_chat: false,
            chat_title: 'Website support',
            show_cookie_consent: false,
          },
        },
      }));

    const response = await GET(
      new Request(`http://localhost/api/public/sites/${siteId}/tracking`, {
        headers: { origin: 'https://example.com' },
      }) as never,
      { params: Promise.resolve({ siteId }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: {
        site_id: siteId,
        track_visitors: true,
        track_actions: false,
        record_screen: false,
        chat: {
          enabled: false,
          accent_color: null,
          position: 'bottom-right',
          title: 'Website support',
          welcome_message: null,
          allow_anonymous_messages: false,
        },
        cookie_consent: false,
      },
    });
  });

  it('checks eligibility even on cached config, without leaking billing fields', async () => {
    const mask = 'v1:' + Buffer.alloc(2048, 15).toString('base64');
    const request = () => GET(new Request('https://example.test') as never,
      { params: Promise.resolve({ siteId }) });
    const data = { site_id: siteId, chat: { enabled: true, launcher_mask: mask } };
    for (const [plan, expected] of [
      ['engine', true], ['foundry', true], ['enterprise', true], ['reactor', true],
      ['commission', false], ['free', false], ['unknown', false], ['credits', false],
    ] as const) {
      mockGetCache.mockResolvedValueOnce({ data });
      const query: any = { select: () => query, eq: () => query, order: () => query,
        limit: () => query, maybeSingle: async () => ({ data: { plan } }) };
      from.mockReturnValueOnce(query);
      const response = await request();
      expect((await response.json()).data.chat).toEqual(expected ? data.chat : { enabled: true });
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
  });

  it('fails closed without caching a partial response when website settings cannot be read', async () => {
    from.mockReturnValueOnce(singleResult({ id: siteId, tracking: { enable_chat: true } }))
      .mockReturnValueOnce(singleResult(null, { message: 'unavailable' }));
    const result = await requestConfig();
    expect(result.status).toBe(503);
    expect(result.headers.get('cache-control')).toContain('no-store');
    expect(mockSetCache).not.toHaveBeenCalled();
    expect((await result.json()).data).toBeUndefined();
  });

  it('shares simultaneous billing reads, not settled grants; outages never expose the custom mark', async () => {
    const mask = 'v1:' + Buffer.alloc(2048, 15).toString('base64');
    const cached = { data: { site_id: siteId, chat: { enabled: true, launcher_mask: mask } } };
    mockGetCache.mockResolvedValueOnce(cached).mockResolvedValueOnce(cached)
      .mockResolvedValueOnce(cached).mockResolvedValueOnce(cached);
    from.mockReturnValueOnce(billingResult({ data: { plan: 'engine' } }))
      .mockReturnValueOnce(billingResult({ error: { message: 'offline' } }))
      .mockReturnValueOnce(billingResult({ data: { plan: 'commission' } }));
    const responses = await Promise.all([requestConfig(), requestConfig()]);
    expect(from).toHaveBeenCalledTimes(1);
    for (const res of responses) expect((await res.json()).data.chat.launcher_mask).toBe(mask);
    expect((await (await requestConfig()).json()).data.chat).toEqual({ enabled: true, launcher_fallback: 'neutral' });
    expect((await (await requestConfig()).json()).data.chat).toEqual({ enabled: true });
    expect(from).toHaveBeenCalledTimes(3);
  });

  it('accepts only a bounded website mask and the effective billing plan', async () => {
    const mask = 'v1:' + Buffer.alloc(2048, 15).toString('base64');
    for (const input of [mask, '<svg/>', 'https://example.test/icon.png']) {
      from.mockReturnValueOnce(singleResult({ id: siteId, tracking: { enable_chat: true } }))
        .mockReturnValueOnce(singleResult({ channels: { website: { chat_launcher_mask: input } } }));
      from.mockReturnValueOnce(billingResult({ data: { plan: 'credits', status: 'active',
        direct_license_id: 'test', direct_license_period_end: '2099-01-01' } }));
      const result = await GET(new Request('https://example.test') as never, { params: Promise.resolve({ siteId }) });
      const chat = (await result.json()).data.chat;
      expect(chat.launcher_mask).toBe(input === mask ? mask : undefined);
      expect(chat.launcher_fallback).toBe(input === mask ? undefined : 'neutral');
      expect(chat).not.toHaveProperty('invalid_launcher');
    }
  });

  it('rejects a mismatched browser origin', async () => {
    mockOriginBelongsToSite.mockResolvedValue(false);
    from
      .mockReturnValueOnce(singleResult({
        id: siteId,
        url: 'https://example.com',
        tracking: {},
      }))
      .mockReturnValueOnce({
        select: jest.fn(() => ({
          eq: (jest.fn() as any).mockResolvedValue({ data: [], error: null }),
        })),
      });

    const response = await GET(
      new Request(`http://localhost/api/public/sites/${siteId}/tracking`, {
        headers: { origin: 'https://attacker.example' },
      }) as never,
      { params: Promise.resolve({ siteId }) },
    );

    expect(response.status).toBe(403);
    expect(from).not.toHaveBeenCalledWith('settings');
  });

  it('rejects invalid site identifiers before querying', async () => {
    const response = await GET(
      new Request('http://localhost/api/public/sites/not-a-uuid/tracking') as never,
      { params: Promise.resolve({ siteId: 'not-a-uuid' }) },
    );

    expect(response.status).toBe(400);
    expect(from).not.toHaveBeenCalled();
  });
});
