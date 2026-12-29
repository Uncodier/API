import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import {
  detectScreenSize,
  extractRequestInfoWithLocation,
} from '@/lib/utils/request-info-extractor';
import { hasAuthenticatedPrincipal } from '@/lib/security/request-rate-limit';
import {
  canAccessSite,
  originBelongsToSite,
} from '@/lib/security/site-access';
import {
  verifyVisitorSessionToken,
  visitorSessionTokenFromRequest,
} from '@/lib/security/visitor-session-token';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { MAX_UTM_LENGTH, normalizeSessionAttribution } from './session-attribution';
import { withoutAttributionRef } from '@/lib/services/tracking-url';

export const createSessionSchema = z.object({
  site_id: z.string().uuid('site_id must be a valid UUID'),
  id: z.string().uuid('id must be a valid UUID').optional(),
  fingerprint: z.string().max(512).optional(),
  url: z.string().url('url must be valid').transform(withoutAttributionRef).optional(),
  referrer: z.string().max(2_048).transform(withoutAttributionRef).optional(),
  // The tracking script sends device_data; normalize its safe fields into the
  // canonical device/browser columns rather than dropping the entire object.
  device_data: z.object({
    screenWidth: z.number().int().nonnegative().max(100_000).optional(),
    screenHeight: z.number().int().nonnegative().max(100_000).optional(),
    pixelRatio: z.number().nonnegative().max(100).optional(),
    orientation: z.string().max(100).optional(),
    browser: z.string().max(100).optional(),
    browserVersion: z.string().max(100).optional(),
    language: z.string().max(100).optional(),
    mobile: z.boolean().optional(),
    tablet: z.boolean().optional(),
    desktop: z.boolean().optional(),
  }).nullish(),
  custom_data: z.record(z.unknown()).optional(),
  utm_source: z.string().max(MAX_UTM_LENGTH).optional(),
  utm_medium: z.string().max(MAX_UTM_LENGTH).optional(),
  utm_campaign: z.string().max(MAX_UTM_LENGTH).optional(),
  utm_term: z.string().max(MAX_UTM_LENGTH).optional(),
  utm_content: z.string().max(MAX_UTM_LENGTH).optional(),
  device: z.object({
    type: z.string().max(100).optional(),
    screen_size: z.string().max(100).optional(),
    os: z.object({
      name: z.string().max(100).optional(),
      version: z.string().max(100).optional(),
    }).optional(),
    pixel_ratio: z.number().optional(),
    orientation: z.string().max(100).optional(),
    memory: z.number().optional(),
    cpu_cores: z.number().optional(),
    touch_support: z.boolean().optional(),
  }).optional(),
  browser: z.object({
    name: z.string().max(100).optional(),
    version: z.string().max(100).optional(),
    language: z.string().max(100).optional(),
  }).optional(),
  location: z.object({
    country: z.string().max(100).optional(),
    region: z.string().max(100).optional(),
    city: z.string().max(100).optional(),
  }).optional(),
  previous_session_id: z.string().uuid().optional(),
  performance: z.object({
    page_load_time: z.number().optional(),
    first_paint: z.number().optional(),
    first_contentful_paint: z.number().optional(),
    dom_interactive: z.number().optional(),
  }).optional(),
  consent: z.object({
    necessary: z.boolean().optional(),
    analytics: z.boolean().optional(),
    marketing: z.boolean().optional(),
    preferences: z.boolean().optional(),
  }).optional(),
});

export const updateSessionSchema = z.object({
  session_id: z.string().uuid('session_id must be a valid UUID'),
  site_id: z.string().uuid('site_id must be a valid UUID'),
  last_activity_at: z.number().optional(),
  current_url: z.string().url('current_url must be valid').transform(withoutAttributionRef).optional(),
  page_views: z.number().int().nonnegative().optional(),
  active_time: z.number().int().nonnegative().optional(),
  custom_data: z.record(z.any()).optional(),
});

export const getSessionParamsSchema = z.object({
  session_id: z.string().uuid('session_id must be a valid UUID'),
  site_id: z.string().uuid('site_id must be a valid UUID'),
});

export function sessionErrorResponse(
  message: string,
  status = 400,
  details: unknown = null,
) {
  return NextResponse.json({
    success: false,
    error: {
      code: status === 404 ? 'not_found' : 'bad_request',
      message,
      details,
      request_id: uuidv4(),
    },
  }, { status });
}

export async function authorizeNewSession(
  request: NextRequest,
  siteId: string,
): Promise<boolean> {
  return hasAuthenticatedPrincipal(request)
    ? canAccessSite(request, siteId)
    : originBelongsToSite(request, siteId);
}

export async function authorizeExistingSession(
  request: NextRequest,
  siteId: string,
  sessionId: string,
): Promise<boolean> {
  if (hasAuthenticatedPrincipal(request)) {
    return canAccessSite(request, siteId);
  }
  return verifyVisitorSessionToken(
    visitorSessionTokenFromRequest(request),
    { siteId, sessionId },
  );
}

export async function canReuseVisitorIdentity(
  request: NextRequest,
  siteId: string,
  visitorId: string,
  previousSessionId?: string,
): Promise<boolean> {
  if (!previousSessionId) return false;
  const authorized = hasAuthenticatedPrincipal(request)
    ? await canAccessSite(request, siteId)
    : await verifyVisitorSessionToken(
        visitorSessionTokenFromRequest(request),
        {
          siteId,
          sessionId: previousSessionId,
          visitorId,
        },
      );
  if (!authorized) return false;
  const { data, error } = await supabaseAdmin
    .from('visitor_sessions')
    .select('id')
    .eq('id', previousSessionId)
    .eq('site_id', siteId)
    .eq('visitor_id', visitorId)
    .maybeSingle();
  return !error && Boolean(data);
}

export async function prepareSessionData(
  sessionData: z.infer<typeof createSessionSchema>,
  sessionId: string,
  visitorId: string,
  startTime: number,
  request: NextRequest,
) {
  try {
    const requestInfo = await extractRequestInfoWithLocation(request);
    const scriptDevice = sessionData.device_data;
    const device = sessionData.device || {
      type: scriptDevice?.mobile ? 'mobile'
        : scriptDevice?.tablet ? 'tablet'
        : scriptDevice?.desktop ? 'desktop' : requestInfo.device.type,
      screen_size: scriptDevice?.screenWidth && scriptDevice?.screenHeight
        ? `${scriptDevice.screenWidth}x${scriptDevice.screenHeight}`
        : detectScreenSize(requestInfo.userAgent),
      os: requestInfo.device.os,
      pixel_ratio: scriptDevice?.pixelRatio,
      orientation: scriptDevice?.orientation,
      touch_support: requestInfo.device.touch_support,
    };
    device.type ||= requestInfo.device.type;
    device.screen_size ||= detectScreenSize(requestInfo.userAgent);
    device.os ||= requestInfo.device.os;
    if (device.touch_support === undefined) {
      device.touch_support = requestInfo.device.touch_support;
    }

    const browser = sessionData.browser || {
      name: scriptDevice?.browser || requestInfo.browser.name,
      version: scriptDevice?.browserVersion || requestInfo.browser.version,
      language: scriptDevice?.language || requestInfo.browser.language,
    };
    browser.name ||= requestInfo.browser.name;
    browser.version ||= requestInfo.browser.version;
    browser.language ||= requestInfo.browser.language;

    const location = sessionData.location || {
      country: requestInfo.location.country,
      region: requestInfo.location.region,
      city: requestInfo.location.city,
    };
    location.country ||= requestInfo.location.country;
    location.region ||= requestInfo.location.region;
    location.city ||= requestInfo.location.city;

    return {
      valid: true as const,
      error: null,
      data: {
        id: sessionId,
        visitor_id: visitorId,
        site_id: sessionData.site_id,
        landing_url: sessionData.url || null,
        current_url: sessionData.url || null,
        // Only the document referrer supplied by the tracker, not HTTP Referer.
        referrer: sessionData.referrer || null,
        ...normalizeSessionAttribution(sessionData),
        started_at: startTime,
        last_activity_at: startTime,
        page_views: 1,
        device,
        browser,
        location,
        previous_session_id: sessionData.previous_session_id || null,
        performance: sessionData.performance || null,
        consent: sessionData.consent || null,
        custom_data: sessionData.custom_data || null,
        is_active: true,
      },
    };
  } catch (error) {
    return {
      valid: false as const,
      error: error instanceof Error ? error.message : 'Invalid session data',
      data: null,
    };
  }
}
