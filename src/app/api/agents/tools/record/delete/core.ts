import { supabaseAdmin } from '@/lib/database/supabase-client';
import { z } from 'zod';

const DeleteRecordSchema = z.object({
  record_id: z.string().uuid(),
  site_id: z.string().uuid(),
  actor_id: z.string().uuid(),
});

export async function deleteRecordCore(params: any) {
  const validated = DeleteRecordSchema.parse(params);

  const { data: record, error } = await supabaseAdmin.rpc('assistant_trash_record', {
    p_site_id: validated.site_id, p_record_id: validated.record_id, p_actor_id: validated.actor_id,
  });
  if (error || !record) {
    throw new Error(`Failed to trash record: ${error?.message || 'No receipt'}`);
  }

  // Trigger db_event for workflows
  try {
    const { fireWorkflowDispatch } = await import('@/lib/services/workflow-robot/dispatch');
    fireWorkflowDispatch({ table: 'records', op: 'delete', row: record, site_id: record.site_id });
  } catch (dispatchErr) {
    console.error('[DeleteRecord] Failed to dispatch workflow event:', dispatchErr);
  }

  return { success: true };
}
