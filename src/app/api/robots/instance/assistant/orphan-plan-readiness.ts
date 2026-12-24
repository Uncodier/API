import { orphanEnrollmentAction, standaloneBirthAction } from '@/app/api/agents/tools/instance_plan/orphan-enrollment';
import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';
import type { RequirementCommandSource } from '@/lib/services/requirement-command';
import { supabaseAdmin } from '@/lib/database/supabase-client';

/** Only the fresh standalone Ask catalog attaches this option. Enrollment does not start work. */
export function offerOrphanPlanEnrollment(plan: RoutedTool, source: RequirementCommandSource, onQueued?: (id:string)=>void) {
  plan.description += ' For a new executable one-off plan requested by the user, set ready_for_execution: true on create to queue it for the standalone plan scheduler. Omit it for a draft, proposal, template, or future automation. Queued does not mean started; do not also call start_plan.';
  plan.parameters = { ...plan.parameters, properties: { ...plan.parameters.properties,
    ready_for_execution: { type: 'boolean', description: 'Create only: explicitly mark this new standalone plan ready for unattended execution. Default false.' },
  } };
  const author = plan.execute;
  plan.execute = async ({ ready_for_execution, ...args }, ...context) => {
    if (ready_for_execution === true && (args.action !== 'create' || args.is_template || args.triggers?.length)) {
      throw new Error('Only a new one-off plan without triggers can be marked ready.');
    }
    const saved = await author(args.action === 'create' && !args.is_template && !args.triggers?.length
      ? { ...args, [ready_for_execution === true ? orphanEnrollmentAction : standaloneBirthAction]: source.actionId } : args, ...context);
    if (ready_for_execution !== true || saved?.success !== true) return saved;
    const row = saved.data;
    if (row?.status !== 'pending' || !row.id || row.metadata?.workflow_run || row.metadata?.workflow_template || row.metadata?.requirement_id) {
      return { ...saved, scheduling: 'not_queued' };
    }
    try {
      const { data, error } = await supabaseAdmin.rpc('enqueue_ready_orphan_plan', {
        p_plan_id: row.id, p_site_id: source.siteId, p_instance_id: source.instanceId,
        p_user_id: source.userId, p_action_id: source.actionId,
      }).abortSignal(AbortSignal.timeout(10_000));
      if (!error && typeof data === 'boolean') {
        if (data) onQueued?.(row.id);
        return { ...saved, scheduling: data ? 'queued' : 'not_queued' };
      }
    } catch { /* A missing acknowledgment is not permission to replay creation. */ }
    return { ...saved, scheduling: 'unconfirmed', message: 'Plan saved; scheduling could not be confirmed. Do not recreate or automatically start it.' };
  };
}
