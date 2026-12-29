import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockEnqueue: any = jest.fn();

jest.unstable_mockModule('@/lib/services/tracking-event-queue', () => ({
  enqueueTrackingEvents: mockEnqueue,
}));
jest.unstable_mockModule('@/lib/security/site-access', () => ({
  canAccessSite: jest.fn(async () => true),
  originBelongsToSite: jest.fn(async () => true),
}));
jest.unstable_mockModule('@/lib/security/visitor-session-token', () => ({
  verifiedVisitorSessionClaims: jest.fn(async () => ({
    siteId, sessionId: '11111111-1111-4111-8111-111111111111', visitorId: '22222222-2222-4222-8222-222222222222',
  })),
  visitorSessionTokenFromRequest: jest.fn(() => 'session-token'),
}));

const { POST } = await import('../route');

const siteId = '33333333-3333-4333-8333-333333333333';

describe('visitor tracking route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEnqueue.mockResolvedValue('1-0');
  });

  it('preserves a client event id and acknowledges only after enqueue', async () => {
    const eventId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const response = await POST(new Request(
      'http://localhost/api/visitors/track',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event_id: eventId,
          site_id: siteId,
          event_type: 'pageview',
          url: 'https://example.com/',
          timestamp: 1000,
        }),
      },
    ) as never);

    expect(response.status).toBe(202);
    expect(mockEnqueue).toHaveBeenCalledWith([
      expect.objectContaining({ id: eventId, timestamp: 1000 }),
    ]);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      event_id: eventId,
      queued: true,
    });
  });

  it('forwards the reference digest for a verified single pageview without identifying the browser', async () => {
    const ref = '88888888-8888-4888-8888-888888888888';
    const response = await POST(new Request('http://localhost/api/visitors/track', {
      method: 'POST', headers: { origin: 'https://shop.example' },
      body: JSON.stringify({ site_id: siteId, event_type: 'pageview', url: 'https://shop.example/',
        attribution_ref: ref, session_id: '11111111-1111-4111-8111-111111111111' }),
    }) as never);
    expect(response.status).toBe(202);
    expect(mockEnqueue.mock.calls[0][0][0].attribution_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(mockEnqueue.mock.calls)).not.toContain(ref);
    await expect(response.json()).resolves.toMatchObject({ queued: true, lead_id: null });
  });

  it('returns 503 when the durable queue is unavailable', async () => {
    mockEnqueue.mockRejectedValue(new Error('Redis unavailable'));

    const response = await POST(new Request(
      'http://localhost/api/visitors/track',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          site_id: siteId,
          event_type: 'pageview',
          url: 'https://example.com/',
        }),
      },
    ) as never);

    expect(response.status).toBe(503);
  });
});
