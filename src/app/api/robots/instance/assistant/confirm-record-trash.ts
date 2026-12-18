import { NextResponse } from 'next/server';
import { z } from 'zod';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import { assertToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { setUserMessageStatus } from './user-message-log';

const id = '([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})';
const command = new RegExp(`^Confirm trash ${id} in ${id}$`);
export function parseRecordTrashConfirmation(message: string) {
  const match = command.exec(message.trim());
  return match ? { recordId: match[1], siteId: match[2] } : undefined;
}
const receipt = z.object({ record:z.object({id:z.string().uuid(),site_id:z.string().uuid()}).passthrough(),deletion_batch_id:z.string().uuid() });
type Scope = { siteId:string; actor:string; instanceId:string; actionId:string; recordId:string };

/** Called only by the winning fresh HTTP submission, never by a tool, cron,
 * replay or workflow. Do not serialize its JWT or the returned row into logs. */
export async function confirmRecordTrash(request: Request, scope: Scope) {
  const { siteId, actor, instanceId, actionId, recordId } = scope;
  let status: 'completed' | 'failed' | 'paused' = 'paused';
  let text = 'The trash operation could not be confirmed. Check Records before trying again.';
  try {
    await assertToolScreenAccess('record', {siteId, userId:actor});
    const { data, error } = await assistantUserDatabase(request).rpc('assistant_trash_record', {
      p_site_id:siteId, p_record_id:recordId,
    }).abortSignal(AbortSignal.timeout(10_000));
    const parsed = receipt.safeParse(data);
    if (error?.code === '42501') { status = 'failed'; text = 'Record unavailable or you do not have permission to move it to Trash.'; }
    else if (!error && parsed.success && parsed.data.record.id === recordId && parsed.data.record.site_id === siteId) {
      status = 'completed'; text = 'The record was moved to Trash.';
      const { fireWorkflowDispatch } = await import('@/lib/services/workflow-robot/dispatch');
      fireWorkflowDispatch({table:'records', op:'delete', row:parsed.data.record, site_id:siteId, event_id:parsed.data.deletion_batch_id});
    }
  } catch { /* Do not retry an uncertain mutation or expose decoder/provider errors. */ }
  const { error } = await supabaseAdmin.from('instance_logs').insert({site_id:siteId, user_id:actor, instance_id:instanceId,
    parent_log_id:actionId, log_type:'system',level:'info',message:text, details:{source:'record_trash_confirmation',response_type:'operational_notice',user_log_id:actionId}});
  if (error || !await setUserMessageStatus(actionId,status)) throw new Error('Confirmation log unavailable');
  const turn={instance_id:instanceId,user_log_id:actionId,execution_status:status};
  return status === 'completed' ? NextResponse.json({success:true,data:{...turn,code:'RECORD_TRASH_CONFIRMED',message:text}}, {headers:{'Cache-Control':'no-store'}})
    : NextResponse.json({success:false,...turn,error:{code:status==='failed'?'RECORD_TRASH_DENIED':'RECORD_TRASH_UNCONFIRMED',message:text}},
        {status:status==='failed'?403:409,headers:{'Cache-Control':'no-store'}});
}
