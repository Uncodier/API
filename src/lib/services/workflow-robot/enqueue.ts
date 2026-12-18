import { start } from 'workflow/api';
import { executeScheduledWorkflow } from '@/app/api/cron/workflows/workflow';

/** Await admission, never the run's returnValue. Do not submit again on an
 * ambiguous acknowledgement. Only the canonical plan ID enters SDK history. */
export async function enqueueWorkflowPlan(runPlanId: string): Promise<void> {
  await start(executeScheduledWorkflow, [runPlanId]);
}