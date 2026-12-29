import { z } from 'zod';
import { assertToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import type { RecordTrash } from '@/app/api/agents/tools/record/assistantProtocol';

const receipt = z.object({
  record: z.object({ id: z.string().uuid(), site_id: z.string().uuid() }).passthrough(),
  deletion_batch_id: z.string().uuid(),
});
type Scope = { siteId: string; actorId: string; instanceId: string; actionId: string; proof: string };

/** Only the request-bound host holds the live proof and delegated user client. */
export function bindRecordTrash(scope: Scope,
  delegate: () => Promise<(name: string, args: Record<string, unknown>) => Promise<unknown>>,
  ensureLive: () => Promise<void>): RecordTrash {
  return async (ids, apply) => {
    const { siteId, actorId, instanceId, actionId, proof } = scope;
    const targets = [...ids].sort();
    try {
      await assertToolScreenAccess('record', { siteId, userId: actorId });
      const rpc = await delegate();
      const data = await rpc('assistant_review_record_trash', {
        p_site: siteId, p_instance: instanceId, p_action: actionId, p_proof: proof, p_ids: targets, p_apply: apply,
      });
      if (!apply) {
        z.object({ review_count: z.literal(ids.length) }).strict().parse(data);
        await ensureLive();
        return { success: true, executed: false, requires_confirmation: true, count: ids.length };
      }
      const results = z.array(receipt).length(ids.length).parse(data);
      if (results.some(({ record }, i) => record.site_id !== siteId || record.id !== targets[i])) throw Error('Invalid receipt');
      const { fireWorkflowDispatch } = await import('@/lib/services/workflow-robot/dispatch');
      for (const row of results) {
        fireWorkflowDispatch({ table: 'records', op: 'delete', row: row.record, site_id: siteId, event_id: row.deletion_batch_id });
      }
      await ensureLive();
      return { success: true, executed: true, moved_to_trash: results.length };
    } catch (error) {
      if (error instanceof Error && error.name === 'RecoveryError') throw error;
      return { success: false, automatic_retry: false, error: apply
        ? 'Trash outcome unverified. Check Records before retrying.' : 'Trash preview unavailable. Nothing was moved.' };
    }
  };
}
