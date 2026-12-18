import { updateInstancePlanCore } from '@/app/api/agents/tools/instance_plan/update/core';
import { OrphanCheckpointError, type OrphanClaim } from '@/app/api/cron/orphan-plans/scope';
import type { CancelInput } from './standalone-cancellation';
import type { cancellationTrace } from './cancellation-trace';

/** Every write, including a reconciliation pause, must still own the revision
 * that selected this step or was acknowledged by this invocation's last write. */
export function planStepWriter(version: string, stepId: string, orphan?: OrphanClaim, check?: () => Promise<void>) {
  let closed = false;
  async function save(params: any, phase: string, gateId?: string) {
    if (closed) throw new Error('Plan cancellation already attempted');
    if (params.status === 'cancelled' || params.steps?.some((s: any) => s.status === 'cancelled')) {
      throw new Error('Cancellation requires the one-shot execution receipt');
    }
    if (check) await check();
    try {
      const result: { success?: boolean; error?: unknown; data?: any } | null | undefined =
        await updateInstancePlanCore(params, { trustedRunner: true, expectedUpdatedAt: version,
        ...(orphan && { orphanActorId: orphan.user_id }) });
      if (result?.success !== true) {
        throw new Error(`Failed to persist plan step ${phase}: ${String(result?.error || 'write was not acknowledged')}`);
      }
      const next = result.data?.updated_at;
      if (typeof next !== 'string' || !next || next === version) throw new Error(`Plan step ${phase} revision unacknowledged`);
      version = next;
    } catch (error) {
      if (orphan && gateId && check) {
        // Only the original pre-dispatch gate can be read back. A pause or a
        // stale start must not adopt another writer's revision and try again.
        const { readBackOrphanGate } = await import('./orphan-gate-readback');
        await check();
        const revision = await readBackOrphanGate(orphan, stepId, gateId, params.steps[0].result.assistant_execution, version);
        if (revision) {
          await check();
          version = revision;
          return;
        }
      }
      if (orphan) throw new OrphanCheckpointError();
      throw error;
    }
  }
  return Object.assign(save, { async cancel(input: CancelInput, trace: ReturnType<typeof cancellationTrace> | undefined,
    recheck: (() => Promise<void>) | undefined) {
    if (closed) throw new Error('Cancellation already attempted');
    closed = true;
    const guard = orphan ? check : recheck;
    if (!guard || (orphan && (input.controlActionId !== undefined || input.planId !== orphan.plan_id || input.userId !== orphan.user_id ||
      input.siteId !== orphan.site_id || input.instanceId !== orphan.instance_id))) return 'unconfirmed';
    try {
      const result = await (await import('./standalone-cancellation')).cancelStandaloneExecution(input, stepId, version, trace, guard, orphan);
      if (result !== 'denied' && result !== 'conflict') return result;
      // Definite no-write only: pause under the SAME revision, after rechecking
      // scope. Keep all old evidence. No new checkpoint, model turn or retry.
      await guard();
      const reply = await updateInstancePlanCore({plan_id:input.planId, site_id:input.siteId, instance_id:input.instanceId, status:'paused'},
        {trustedRunner:true,expectedUpdatedAt:version,...(orphan && {orphanActorId:orphan.user_id})});
      if (reply?.success !== true || reply.data?.id !== input.planId || reply.data?.status !== 'paused' ||
          typeof reply.data.updated_at !== 'string' || !reply.data.updated_at || reply.data.updated_at === version) return 'unconfirmed';
      return result;
    } catch { return 'unconfirmed'; }
  } });
}