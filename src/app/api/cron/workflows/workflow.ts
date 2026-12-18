import { executeScheduledWorkflowStep } from './steps';

/** Shared by cron, event triggers, manual/dry runs and explicit resumes. */
export async function executeScheduledWorkflow(runPlanId: string) {
  'use workflow';
  for (;;) {
    const result = await executeScheduledWorkflowStep(runPlanId);
    if (result.status !== 'checkpointed') return result;
  }
}