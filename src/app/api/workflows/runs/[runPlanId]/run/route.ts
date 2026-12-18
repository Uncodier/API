import { NextRequest, NextResponse } from 'next/server';
import { enqueueWithReceipt } from '../../../run-receipt';
import { prepareExplicitWorkflowResume } from '@/lib/services/workflow-robot/turn-checkpoint';
import { authorizeWorkflowRunWrite } from '@/lib/services/workflow-robot/route-access';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ runPlanId: string }> },
) {
  try {
    const { runPlanId } = await params;
    const denied = await authorizeWorkflowRunWrite(request, runPlanId);
    if (denied) return denied;
    if (!await prepareExplicitWorkflowResume(runPlanId)) {
      return NextResponse.json({ error: 'Workflow run cannot be resumed' }, { status: 409 });
    }
    return await enqueueWithReceipt(runPlanId);
  } catch {
    console.error('[WorkflowRunResume] Workflow admission failed');
    return NextResponse.json({ success: false, error: 'Failed to run workflow' }, { status: 500 });
  }
}
