import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { canToolPrincipalAccessSite, resolveToolRequestPrincipal } from '@/lib/security/tool-request-principal';
import { effortAccessStatus } from '../effort-access';
import { admitAssistantRouting, askEffortCapability } from '../execution-routing';

const site = z.string().uuid();
const reply = (status: number, capability?: { supported: boolean; brain: boolean }) => NextResponse.json(
  capability ?? {},
  { status, headers: { 'Cache-Control': 'private, no-store' } },
);

/** Site-wide tools capability for an Ask draft. No instance lookup, credit
 * admission, inference or control over the routing pinned at submission. */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const parsed = site.safeParse(params.get('site_id'));
  if (!parsed.success || params.size !== 1) return reply(400);
  const siteId = parsed.data;
  if (!request.headers.get('authorization')?.startsWith('Bearer ') || request.headers.has('x-api-key')) return reply(401);
  try {
    const principal = await resolveToolRequestPrincipal(request);
    if (!principal) return reply(401);
    if (principal.internal || !principal.userId || principal.userSession !== true ||
        !await canToolPrincipalAccessSite(principal, siteId)) return reply(403);
    const permission = await effortAccessStatus(request, siteId, principal.userId);
    if (permission !== 200) return reply(permission);
    const routing = await admitAssistantRouting(siteId);
    return reply(200, await askEffortCapability(routing));
  } catch {
    // A policy/credential or storage failure is unknown, not unsupported.
    return reply(503);
  }
}