import { NextResponse } from 'next/server';
import { processPendingWorkTick } from '@/lib/services/robot-instance/pending-work';
import { reconcileQueue } from '@/lib/services/robot-instance/queue-reconciliation';
import { withCronObservation } from '@/lib/status/cron-observation';

export const maxDuration = 300;
export const dynamic = 'force-dynamic';

async function runCron(req: Request) {
  const authHeader = req.headers.get('authorization');
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // A transient status outage must not suspend ordinary ready-queue work.
    const recovery = await reconcileQueue().catch(() => {
      console.warn('[CronPendingWork] Queue reconciliation unavailable');
      return { unavailable: true };
    });
    const results = await processPendingWorkTick();
    return NextResponse.json({
      message: `Processed ${results.length} instance queues`,
      results, recovery,
    });
  } catch (err: any) {
    console.error('[CronPendingWork] Failed:', err);
    return NextResponse.json({ error: err.message || 'Failed to process pending work' }, { status: 500 });
  }
}

export const GET = withCronObservation('pending-work', runCron);
