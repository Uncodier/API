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
    siteId,
    sessionId,
    visitorId,
    expiresAt: Date.now() + 60_000,
  })),
  visitorSessionTokenFromRequest: jest.fn(() => 'session-token'),
}));

const { POST } = await import('../route');

const sessionId = '11111111-1111-4111-8111-111111111111';
const visitorId = '22222222-2222-4222-8222-222222222222';
const siteId = '33333333-3333-4333-8333-333333333333';

describe('visitor tracking batch route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEnqueue.mockResolvedValue('1-0');
  });

  it('queues validated events without touching Supabase', async () => {
    const response = await POST(new Request(
      'http://localhost/api/visitors/track-batch',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'test-agent',
          'x-forwarded-for': '203.0.113.10, 10.0.0.1',
        },
        body: JSON.stringify([
          {
            event_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            site_id: siteId,
            visitor_id: visitorId,
            session_id: sessionId,
            event_type: 'pageview',
            url: 'https://example.com/',
            timestamp: 1000,
          },
          {
            event_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            site_id: siteId,
            visitor_id: visitorId,
            session_id: sessionId,
            event_type: 'click',
            url: 'https://example.com/',
            timestamp: 1001,
            properties: { x: 10, y: 20 },
          },
        ]),
      },
    ) as never);

    expect(response.status).toBe(202);
    expect(mockEnqueue).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        event_type: 'pageview',
        ip: '203.0.113.10',
      }),
      expect.objectContaining({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        properties: { x: 10, y: 20 },
      }),
    ]);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      accepted: 2,
      queued: true,
      queue_message_id: '1-0',
    });
  });

  it('rejects an empty batch without enqueueing', async () => {
    const response = await POST(new Request(
      'http://localhost/api/visitors/track-batch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([]),
      },
    ) as never);

    expect(response.status).toBe(400);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('only admits pageview references for verified sessions from the page origin', async () => {
    const ref = '55555555-5555-4555-8555-555555555555';
    const page = { site_id: siteId, visitor_id: visitorId, session_id: sessionId, event_type: 'pageview',
      url: `https://example.com/?mk_ref=${ref}&utm_source=email`, attribution_ref: ref, lead_id: visitorId };
    const send = (events: unknown[]) => POST(new Request('http://localhost/api/visitors/track-batch', {
      method: 'POST', headers: { origin: 'https://example.com' }, body: JSON.stringify(events),
    }) as never);
    expect((await send([page, { ...page, event_type: 'click' }, { ...page, url: 'https://other.test/' },
      { ...page, attribution_ref: 'invalid' }])).status).toBe(202);
    const [first, ...ignored] = mockEnqueue.mock.calls[0][0];
    expect(first).toMatchObject({ attribution_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      attribution_origin: 'https://example.com', url: 'https://example.com/?utm_source=email' });
    expect(first.data).not.toHaveProperty('lead_id');
    expect(JSON.stringify(mockEnqueue.mock.calls)).not.toContain(ref);
    for (const event of ignored) expect(event).not.toHaveProperty('attribution_hash');
    expect((await send([{ ...page, session_id: undefined }])).status).toBe(202);
    expect(mockEnqueue.mock.calls[1][0][0]).not.toHaveProperty('attribution_hash');
  });

  it('rejects mixed session and sessionless events', async () => {
    const response = await POST(new Request(
      'http://localhost/api/visitors/track-batch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([
          {
            site_id: siteId,
            visitor_id: visitorId,
            session_id: sessionId,
            event_type: 'pageview',
            url: 'https://example.com/',
          },
          {
            site_id: siteId,
            event_type: 'pageview',
            url: 'https://example.com/next',
          },
        ]),
      },
    ) as never);

    expect(response.status).toBe(400);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('uses the supported id alias as the visitor id', async () => {
    const response = await POST(new Request(
      'http://localhost/api/visitors/track-batch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{
          site_id: siteId,
          id: visitorId,
          session_id: sessionId,
          event_type: 'pageview',
          url: 'https://example.com/',
        }]),
      },
    ) as never);

    expect(response.status).toBe(202);
    expect(mockEnqueue).toHaveBeenCalledWith([
      expect.objectContaining({ visitor_id: visitorId }),
    ]);
  });

  it('returns 503 so the client can retry when Redis is unavailable', async () => {
    mockEnqueue.mockRejectedValue(new Error('Redis unavailable'));

    const response = await POST(new Request(
      'http://localhost/api/visitors/track-batch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{
          site_id: siteId,
          event_type: 'pageview',
          url: 'https://example.com/',
        }]),
      },
    ) as never);

    expect(response.status).toBe(503);
  });

  it('rejects malformed event-specific payloads as one batch', async () => {
    const response = await POST(new Request(
      'http://localhost/api/visitors/track-batch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{
          site_id: siteId,
          event_type: 'purchase',
          url: 'https://example.com/',
          properties: { order_id: 'order-1' },
        }]),
      },
    ) as never);

    expect(response.status).toBe(400);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });
});
