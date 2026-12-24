import { assistantFeature } from '@/lib/harness/assistant-features';
import { isPlanUuid } from '@/app/api/cron/orphan-plans/scope';

/** The existing enrollment row is the durable intent. Losing this notification
 * leaves that row for the ordinary orphan scan. Neither start nor a duplicate
 * notification grants ownership: runOrphanPlan locks and claims the exact row. */
export async function notifyEnrolledPlans(ids:string[]) {
  if (!assistantFeature('enrollment', process.env)) return;
  for (const id of new Set(ids.filter(isPlanUuid))) {
    try {
      const { start } = await import('workflow/api');
      const { runOrphanPlan } = await import('@/app/api/cron/orphan-plans/workflow');
      await start(runOrphanPlan,[id]);
    } catch {
      console.warn('[Assistant] Plan notification unconfirmed; durable enrollment retained');
    }
  }
}