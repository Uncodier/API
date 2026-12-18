/** Workflow-safe presentation only; the caller owns pausing the action. */
export function planLockOutcome(instanceId:string, status:string, lock:'unavailable'|'contended'): {
  instance_id:string;status:string;success:false;message:string;assistant_response:string;instance_node_id?:never;execution_status?:never
} {
  return { instance_id:instanceId,status,success:false,message:`Plan execution skipped because the lock is ${lock}`,
    assistant_response:lock === 'contended' ? 'Plan execution skipped (already running)' : 'Plan execution temporarily unavailable' };
}

export function exhaustedPlanOutcome(instanceId:string, status:string, planId:string, stepId:string,
  usage:Record<string,unknown>, instanceNodeId?:string) {
  return {instance_id:instanceId,status,success:false,execution_status:'exhausted',resumable:true,
    message:'Plan execution paused at the step turn limit; the plan is not complete',
    assistant_response:'This plan step is still incomplete. Its progress has been saved; ask to continue to resume it without restarting completed turns.',
    usage,plan_id:planId,plan_step_id:stepId,instance_node_id:instanceNodeId};
}
