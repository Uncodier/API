import { advanceWorkflowPlan } from '@/lib/services/workflow-robot/run-plan';

export async function executeScheduledWorkflowStep(runPlanId: string) {
  'use step';
  // Only public progress crosses the SDK boundary. The runner reacquires
  // ownership and reads the private checkpoint inside each invocation.
  try {
    const { status, steps_completed } = await advanceWorkflowPlan(runPlanId);
    return { run_plan_id: runPlanId, status, steps_completed };
  } catch {
    // Provider/DB error details are not safe workflow history. No replay.
    throw new Error('Workflow turn outcome unconfirmed');
  }
}
executeScheduledWorkflowStep.maxRetries = 0;