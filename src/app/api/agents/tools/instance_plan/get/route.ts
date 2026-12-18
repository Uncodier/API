import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { BodyTooLargeError, readBoundedText } from '@/lib/security/request-body';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { getInstancePlansCore, InstancePlansReadForbiddenError } from './core';
import { resolveToolRequestPrincipal, canToolPrincipalAccessSite } from '@/lib/security/tool-request-principal';

export async function POST(request: NextRequest) {
  try {
    const principal = await resolveToolRequestPrincipal(request);
    if (!principal) return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
    const body = z.record(z.unknown()).parse(JSON.parse(await readBoundedText(request, 8192)));
    const siteId = z.string().uuid().parse(body.site_id);
    if (!await canToolPrincipalAccessSite(principal, siteId)) {
      return NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 });
    }
    if (!principal.internal && !principal.userSession && (!principal.userId || !principal.siteId)) {
      return NextResponse.json({success:false,error:'Forbidden'}, {status:403});
    }
    const result = await getInstancePlansCore(body, { ...principal,
      ...(principal.userSession ? {sessionDb:assistantUserDatabase(request)} : {ownPlansOnly:!principal.internal}) });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof InstancePlansReadForbiddenError) {
      return NextResponse.json({ success: false, error: 'Forbidden' }, { status: 403 });
    }
    if (error instanceof BodyTooLargeError) return NextResponse.json({ success: false, error: 'Request too large' }, { status: 413 });
    if (error instanceof SyntaxError || error instanceof z.ZodError) return NextResponse.json({ success: false, error: 'Invalid filters' }, { status: 400 });
    return NextResponse.json({ success: false, error: 'Plan list unavailable' }, { status: 503 });
  }
}