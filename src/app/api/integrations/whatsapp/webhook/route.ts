import { NextRequest, NextResponse } from 'next/server';
import { handleMetaWebhookPost } from './post-handler';
import { saveMetaHistory } from './save-history';

export async function GET(request: NextRequest) {
  const verifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  if (!verifyToken) return new NextResponse('Verification unavailable', { status: 503 });
  const query = request.nextUrl.searchParams;
  const challenge = query.get('hub.challenge');
  if (query.get('hub.mode') !== 'subscribe' || query.get('hub.verify_token') !== verifyToken || !challenge) {
    return new NextResponse('Verification failed', { status: 403 });
  }
  return new NextResponse(challenge, { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
}

/** Authenticated, site-bound history only. No inference, media fetch or reply. */
export function POST(request: NextRequest) {
  return handleMetaWebhookPost(request, saveMetaHistory);
}
