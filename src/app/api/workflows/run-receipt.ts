import { NextResponse } from 'next/server';
import { enqueueWorkflowPlan } from '@/lib/services/workflow-robot/enqueue';
import type { MaterializeRunResult } from '@/lib/services/workflow-robot/types';

export async function enqueueWithReceipt(
  runPlanId: string,
  run?: Pick<MaterializeRunResult, 'workflow_run_id' | 'dry_run'>,
) {
  // Never serialize materialized steps, payload, private checkpoints or an SDK
  // handle. This receipt is not a step result (including for dry runs).
  const identity = {
    run_plan_id: runPlanId,
    ...(run && { workflow_run_id: run.workflow_run_id, dry_run: run.dry_run }),
  };
  try {
    await enqueueWorkflowPlan(runPlanId);
  } catch {
    return NextResponse.json({ ...identity, status: 'unconfirmed',
      error: 'Workflow submission was not confirmed. Check this run before submitting again.' }, { status: 503 });
  }
  return NextResponse.json({ ...identity, status: 'accepted' }, { status: 202 });
}