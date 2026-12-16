/** Workflow-safe presentation only; the caller owns pausing the action. */
export function exhaustedPlanOutcome(instanceId:string, status:string, planId:string, stepId:string,
  usage:Record<string,unknown>, instanceNodeId?:string) {
  return {instance_id:instanceId,status,success:false,execution_status:'exhausted',resumable:true,
    message:'Plan execution paused at the step turn limit; the plan is not complete',
    assistant_response:'This plan step is still incomplete. Its progress has been saved; ask to continue to resume it without restarting completed turns.',
    usage,plan_id:planId,plan_step_id:stepId,instance_node_id:instanceNodeId};
}
