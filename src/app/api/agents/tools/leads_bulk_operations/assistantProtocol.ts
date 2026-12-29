import { z } from 'zod';
import type { BusinessToolHost } from '@/lib/services/tool-execution-context';
import { delegatedLeadParameters, delegatedOperations, leadBulkParameters, leadBulkSchema } from './schema';

const hostSchema = z.object({
  siteId: z.string().uuid(), userId: z.string().uuid(), instanceId: z.string().uuid(), actionId: z.string().uuid(),
}).strict();

const runnerSchema = z.object({
  run:hostSchema.omit({actionId:true}).extend({requirementId:z.string().uuid(),sessionId:z.string().uuid(),
    executionGeneration:z.number().int().nonnegative(),runId:z.string().min(1).max(200)}),
  lease:z.string().min(1).max(200),assertActive:z.custom<()=>Promise<void>>(fn=>typeof fn==='function'),
}).strict();

export function leadBulkOperationsTool(host: BusinessToolHost) {
  const scope = z.union([hostSchema,runnerSchema]).safeParse(host);
  const delegated = scope.success && 'run' in scope.data;
  const common = {create:['leads'],assign_to_me:['lead_ids'],assign_to_member:['lead_ids','assignee_id'],change_status:['lead_ids','status']};
  return {
    name: 'leads_bulk_operations',
    requiredByAction: delegated ? common : {
      ...common, delete: ['lead_ids'],
      job_open: ['operation'], job_select: ['operation', 'selection_filter'],
      job_add: { required: ['job_id', 'batch_number'], anyOf: [{ required: ['leads'] }, { required: ['lead_ids'] }] },
      job_preview: ['job_id', 'batch_number'], job_seal: ['job_id', 'expected_count'], job_submit: ['job_id', 'expected_count'],
      job_status: ['job_id'], job_cancel: ['job_id'],
    },
    description: delegated ? [
      'Bulk CRM leads: create, assign or change status within the current objective. Use batches of 1–50. No deletion or separate job.',
      'Create requires name and email or phone. Repeated email or phone in the batch or visible CRM blocks the whole insert. Reconcile conflicting row numbers, never merge shared family contacts. Resolve exact lead and teammate user IDs before assigning.',
      'Preview with dry_run=true. Apply that identical batch using dry_run=false, preview_id and expected_count=matched_count. Resolve any missing IDs first.',
      'For larger selections continue sequential batches, keeping confirmed counts. For uncertain writes only recover the same preview and payload. Never count replayed receipts twice.',
    ].join(' ') : [
      'Bulk CRM lead operations: create, assign, change status, or delete. Up to 50 leads per request; durable jobs accept multiple batches.',
      'For existing leads, use leads(list) to resolve the exact UUIDs; never guess, infer all leads from a partial page, or silently narrow a requested selection.',
      'For assign_to_member, resolve the teammate in the current site with calendars(list, query), and use team_members[].user_id as assignee_id. If there is no unambiguous match, ask the user. Do not guess an ID.',
      'Preview first (dry_run=true, the default). Apply the exact same batch with dry_run=false, preview_id from the preview, and expected_count from matched_count. Resolve missing IDs before applying.',
      'Delete permanently removes leads and may remove linked records. Only owners/admins can delete. Show the preview to the user and ask naturally. Set approved=true on apply only when the next user reply clearly approves deleting that unchanged selection. Do not confirm on their behalf.',
      'Report actual affected_count. If a write result is unknown, replay only the same preview_id and parameters to recover its receipt; never start a new preview to retry that write. Use sendBulkMessages for messaging, not this tool.',
      'For more than 50 leads, use job_open with operation and any required status or assignee_id. Send job_add with job_id, batch_number starting at 1, and up to 50 exact IDs or create drafts per call. Add all requested leads before sealing; never silently truncate or replace a missing selection.',
      'If the user explicitly requests all accessible leads or an exact current status, use job_select with operation and selection_filter {all:true} or {status:...}, instead of enumerating IDs. The cron prepares the manifest. Poll job_status; selecting is not ready. Do not substitute a wider filter or submit automatically from a partial count.',
      'Seal using job_seal with job_id and expected_count equal to the intended total. For delete, show the job preview and ask naturally. Only if the next user reply clearly approves the unchanged deletion, use job_submit with approved=true and the same job_id and expected_count. Queued does not mean applied.',
      'Use job_status with job_id for progress. Batches commit in sequence; a permanent error stops later batches without rolling back completed batches. job_cancel stops remaining batches, not completed work. Retry uncertain job commands with identical arguments; never create a replacement job to retry.',
      'After sealing, job_preview returns the exact selection by batch_number (start at 1, follow next_batch_number). For delete, show the first page and offer the remaining pages before requesting confirmation. If a reviewed page contains a changed or unavailable lead, do not submit; report the stale selection and ask to prepare a new one. A count alone is not a reviewed list.',
    ].join('\n'),
    parameters: delegated ? delegatedLeadParameters : leadBulkParameters,
    execute: async (args: unknown) => {
      if (!scope.success) return { success: false, executed: false, error: 'A verified assistant action or objective is required.' };
      const input = leadBulkSchema.safeParse(args);
      if (!input.success) return { success: false, executed: false, error: 'Invalid lead bulk operation parameters.',
        issues: input.error.issues.map(({ path, message }) => ({ path, message })) };
      if ('run' in scope.data) {
        if (!delegatedOperations.some(action=>action===input.data.action) || input.data.approved) {
          return {success:false,executed:false,code:'INTERACTIVE_ACTION_REQUIRED',error:'This operation requires a verified human turn.'};
        }
        await scope.data.assertActive();
      } else if (input.data.action.startsWith('job_')) {
        const { executeLeadBulkJob } = await import('./jobs');
        return executeLeadBulkJob(scope.data, input.data);
      }
      const { executeLeadBulkOperation } = await import('./core');
      return executeLeadBulkOperation(scope.data, input.data);
    },
  };
}