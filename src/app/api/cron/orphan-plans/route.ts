import { start } from 'workflow/api';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { withCronObservation } from '@/lib/status/cron-observation';
import { runOrphanPlan } from '@/app/api/cron/orphan-plans/workflow';
import { isPlanUuid } from './scope';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';
const LIMIT = 5;

async function runCron() {
  try {
    const { data, error } = await supabaseAdmin.rpc('list_ready_orphan_plans').limit(LIMIT);
    if (error || !Array.isArray(data) || !data.every(isPlanUuid)) throw new Error();
    const ids = [...new Set<string>(data.slice(0, LIMIT))];
    const results = await Promise.allSettled(ids.map(id => start(runOrphanPlan, [id])));
    const accepted = results.filter(r => r.status === 'fulfilled').length;
    return Response.json({ accepted, unconfirmed: ids.length - accepted }, { status: accepted === ids.length ? 200 : 503 });
  } catch {
    return Response.json({ error: 'Orphan plan scan unavailable' }, { status: 503 });
  }
}

export const GET = withCronObservation('orphan-plans', runCron);
