import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import { withoutAttributionRef } from './tracking-url';
import type { VisitorTrackingEvent } from '@/lib/validation/visitor-tracking-event';

export interface QueuedTrackingEvent {
  attribution_hash?: string;
  attribution_origin?: string;
  id: string;
  site_id: string;
  event_type: string;
  event_name: string | null;
  url: string;
  referrer: string | null;
  visitor_id: string | null;
  session_id: string | null;
  segment_id: string | null;
  timestamp: number;
  properties: Record<string, unknown>;
  user_agent: string | null;
  ip: string | null;
  data: Record<string, unknown>;
}

export function trackingRequestContext(request: Request, verifiedSession: boolean): {
  ip?: string;
  userAgent?: string;
  verifiedOrigin?: string;
} {
  const forwardedFor = request.headers.get('x-forwarded-for');
  return {
    verifiedOrigin: verifiedSession ? request.headers.get('origin') || undefined : undefined,
    ip:
      forwardedFor?.split(',')[0]?.trim()
      || request.headers.get('x-real-ip')
      || undefined,
    userAgent: request.headers.get('user-agent') || undefined,
  };
}

export function prepareTrackingEvents(
  events: VisitorTrackingEvent[],
  context: ReturnType<typeof trackingRequestContext>,
): QueuedTrackingEvent[] {
  return events.map((event) => {
    const timestamp = Math.trunc(event.timestamp || Date.now());
    const ip = context.ip || event.ip || null;
    const userAgent = context.userAgent || event.user_agent || null;
    const url = withoutAttributionRef(event.url);
    const referrer = event.referrer && withoutAttributionRef(event.referrer);
    const reference = event.event_type === 'pageview' && event.attribution_ref;
    const attributed = reference && event.session_id && event.visitor_id && context.verifiedOrigin
      && new URL(url).origin === context.verifiedOrigin;
    const data = { ...event, url, referrer };
    if ('attribution_ref' in data) delete data.attribution_ref;

    return {
      ...(attributed && reference ? {
        attribution_hash: createHash('sha256').update(reference.toLowerCase()).digest('hex'),
        attribution_origin: context.verifiedOrigin,
      } : {}),
      id: event.event_id || uuidv4(),
      site_id: event.site_id,
      event_type: event.event_type,
      event_name: 'event_name' in event ? event.event_name : null,
      url,
      referrer: referrer || null,
      visitor_id: event.visitor_id || event.id || null,
      session_id: event.session_id || null,
      segment_id: event.segment_id || null,
      timestamp,
      properties: event.properties || {},
      user_agent: userAgent,
      ip,
      data: {
        ...data,
        timestamp,
        user_agent: userAgent,
        ip,
      },
    };
  });
}
