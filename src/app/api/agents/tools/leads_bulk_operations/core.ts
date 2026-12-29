import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { BusinessToolHost } from '@/lib/services/tool-execution-context';
import type { LeadBulkInput } from './schema';

const uuid = z.string().uuid();
const previewReceipt = z.object({ success: z.literal(true), dry_run: z.literal(true), matched_count: z.number().int(),
  affected_count: z.literal(0), missing_lead_ids: z.array(uuid), preview_id: uuid.optional() }).passthrough();
const executionReceipt = z.object({ success: z.literal(true), dry_run: z.literal(false), preview_id: uuid,
  affected_count: z.number().int(), affected_lead_ids: z.array(uuid), replayed: z.boolean() }).passthrough();

const rejected = {
  access_denied: 'Lead bulk operation is not permitted for this user or session.',
  invalid_assignee: 'No changes applied. Choose a team member with active access to this site.',
  invalid_preview: 'Preview not found, expired, or does not match this exact batch. If a previous write outcome is unknown, reconcile before starting a new preview.',
  selection_changed: 'No changes applied. The selected leads or their revisions changed. Preview and review again.',
  contact_conflict: 'No changes applied. Check the indicated one-based input rows for repeated email addresses or phones, including existing visible leads. Never silently merge or discard a shared family contact.',
  confirmation_required: 'Ask the user to review the preview and explicitly approve the unchanged deletion in their own words in the same chat.',
} as const;

function noWrite(code: string, error: string) {
  return { success: false, executed: false, effectStarted:false, code, error };
}

export async function executeLeadBulkOperation(host: BusinessToolHost, input: LeadBulkInput) {
  const previewId = input.preview_id?.toLowerCase();
  const { action, dry_run } = input;
  const payload = action === 'create' ? { leads: input.leads }
    : { lead_ids: [...(input.lead_ids ?? [])].sort(),
      ...(action === 'change_status' ? { status: input.status } : {}),
      ...(action === 'assign_to_member' ? { assignee_id: input.assignee_id } : {}) };
  const unavailable = () => dry_run
    ? noWrite('LEAD_BULK_UNAVAILABLE', 'The preview is unavailable. No lead write was requested.')
    : { success: false, code: 'LEAD_BULK_OUTCOME_UNKNOWN', preview_id: previewId,
      error: 'Could not verify the outcome. Use only the same preview_id and parameters to recover the receipt; do not start a new batch.' };

  try {
    const actor = 'run' in host ? host.run : host;
    const authority = 'run' in host ? {
      p_requirement_id:host.run.requirementId,p_session_id:host.run.sessionId,p_run_id:host.run.runId,
      p_generation:host.run.executionGeneration,p_lease:host.lease,
    } : {p_action_id:host.actionId};
    const { data, error } = await supabaseAdmin.rpc('run' in host ? 'requirement_leads_bulk' : 'assistant_leads_bulk', {
      p_site_id: actor.siteId, p_user_id: actor.userId, p_instance_id: actor.instanceId, ...authority,
      p_operation: action, p_payload: input.approved ? { ...payload, approved: true } : payload, p_preview_id: previewId ?? null, p_expected_count: input.expected_count ?? null,
    }).abortSignal(AbortSignal.timeout(15_000));
    if (error) {
      if (error.code === '42501') return noWrite('LEAD_BULK_ACCESS_DENIED', rejected.access_denied);
      if (['PGRST202', '42883'].includes(error.code)) return noWrite('LEAD_BULK_UNAVAILABLE', 'Lead bulk operations are unavailable. Check that the database migration is deployed.');
      if (/^(22|23)\d{3}$/.test(error.code)) return noWrite('LEAD_BULK_WRITE_REJECTED', error.code === '23503'
        ? 'Linked records prevented the entire batch from being applied.' : error.code === '23505'
          ? 'A conflicting lead prevented the entire batch from being applied.' : 'The database rejected the entire batch.');
      return unavailable();
    }
    if (data?.success === false && typeof data.code === 'string' && Object.hasOwn(rejected, data.code)) {
      if (data.code === 'contact_conflict' && 'run' in host && action === 'create') {
        const positions = z.array(z.number().int().positive().max(input.leads?.length ?? 0)).min(1).max(50).safeParse(data.rows);
        if (!positions.success) return unavailable();
        return { ...noWrite('LEAD_BULK_CONTACT_CONFLICT', rejected.contact_conflict), rows: positions.data };
      }
      return noWrite(`LEAD_BULK_${data.code.toUpperCase()}`, rejected[data.code as keyof typeof rejected]);
    }
    if (dry_run) {
      // Fail closed during a rolling upgrade; never relay legacy chat commands.
      if (action === 'delete' && data?.preview_id && data.requires_confirmation !== true) return unavailable();
      const receipt = previewReceipt.safeParse(data);
      return receipt.success && (!('run' in host) || (data.action===action &&
        data.matched_count+data.missing_lead_ids.length===(input.leads??input.lead_ids)?.length &&
        (data.missing_lead_ids.length>0 ? !data.preview_id : !!data.preview_id))) && (action !== 'assign_to_member' || receipt.data.assignee_id === input.assignee_id)
        ? receipt.data : unavailable();
    }
    const receipt = executionReceipt.safeParse(data);
    return receipt.success && (!('run' in host) || data.action===action) && receipt.data.preview_id === previewId && receipt.data.affected_count === input.expected_count
      && receipt.data.affected_lead_ids.length === receipt.data.affected_count
      && (action !== 'assign_to_member' || receipt.data.assignee_id === input.assignee_id)
      && new Set(receipt.data.affected_lead_ids).size === receipt.data.affected_count ? receipt.data : unavailable();
  } catch {
    return unavailable();
  }
}