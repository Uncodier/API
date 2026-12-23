import { withCronObservation } from '@/lib/status/cron-observation';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

async function runCron(request: Request) {
  if (request.method !== 'GET' || new URL(request.url).search) return Response.json({ success: false }, { status: 400 });
  const { sweepMail } = await import('@/lib/services/email/web-mail-sweep');
  try {
    await sweepMail();
    return Response.json({ success: true });
  } catch { return Response.json({ success: false }, { status: 503 }); }
}

export const GET = withCronObservation('web-mail', runCron);