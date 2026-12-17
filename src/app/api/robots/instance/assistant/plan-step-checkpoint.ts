import { updateInstancePlanCore } from '@/app/api/agents/tools/instance_plan/update/core';
import { OrphanCheckpointError, type OrphanClaim } from '@/app/api/cron/orphan-plans/scope';

/** Every write, including a reconciliation pause, must still own the revision
 * that selected this step or was acknowledged by this invocation's last write. */
export function planStepWriter(version: string, stepId: string, orphan?: OrphanClaim, check?: () => Promise<void>) {
  return async function save(params: any, phase: string, gateId?: string) {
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
  };
}