import { supabaseAdmin } from '@/lib/database/supabase-client';

export interface InboundActionScope {
  instanceId: string;
  siteId: string;
  userId: string;
  userMessageLogId: string;
  messageSid: string;
}

export interface WhatsAppMediaState {
  reference_version?: 1;
  status: 'pending' | 'ready' | 'partial' | 'failed';
  items: Array<{
    index: number;
    contentType?: string;
    status: 'pending' | 'ready' | 'failed';
    transcription?: 'ready' | 'failed';
    asset_id?: string;
    transcript?: string;
    transcript_truncated?: true;
  }>;
}

function scopedAction(scope: InboundActionScope) {
  return supabaseAdmin.from('instance_logs')
    .select('id,details')
    .eq('id', scope.userMessageLogId).eq('instance_id', scope.instanceId)
    .eq('site_id', scope.siteId).eq('user_id', scope.userId)
    .eq('log_type', 'user_action').eq('trusted_user_action', true)
    .eq('details->>message_sid', scope.messageSid);
}

/** Independent Gear turns retain exact ownership; legacy turns remain newest-only. */
export async function isCurrentWhatsAppAction(scope: InboundActionScope): Promise<boolean> {
  const { data: action, error: actionError } = await scopedAction(scope).maybeSingle();
  if (actionError) throw new Error('Failed to read WhatsApp action ownership');
  if (!action || action.details?.status !== 'running' || action.details?.assistant_recovery) return false;
  // This ingress-only check receives the freshly admitted server action ID.
  // Recovery/delivery require the protected Gear snapshot, which does not exist yet.
  if (action.details.gear_independent_turn === true) return true;
  // Another authorized instance member's action also supersedes this turn.
  const { data, error } = await supabaseAdmin.from('instance_logs').select('id')
    .eq('instance_id', scope.instanceId).eq('site_id', scope.siteId)
    .eq('log_type', 'user_action').eq('trusted_user_action', true)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(1);
  if (error) throw new Error('Failed to read latest WhatsApp action');
  return data?.[0]?.id === scope.userMessageLogId;
}

/**
 * Enrich only the admitted row, including when superseded. Never reinsert it or
 * change its ordering/status. Before workflow initialization details are small;
 * compare the entire JSON to preserve concurrent cancellation/requirement tags.
 * Once recovery has frozen the turn, fail closed rather than rewrite its input.
 */
export async function finalizeWhatsAppAction(
  scope: InboundActionScope, media?: WhatsAppMediaState,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data, error } = await scopedAction(scope).maybeSingle();
    if (error) throw new Error('Failed to read admitted WhatsApp message');
    if (!data || !data.details || typeof data.details !== 'object' || Array.isArray(data.details)) return false;
    const details = data.details;
    if (Object.hasOwn(details, 'assistant_recovery')) return false;
    if (!media) return true; // A text-only reply may have quote context but no attachment state to persist.
    const observed = JSON.stringify(details);
    if (observed.length > 16_000) throw new Error('Gear action details exceed finalization budget');
    const { data: saved, error: saveError } = await supabaseAdmin.from('instance_logs')
      // The mention ACL binds the original message to its author, even for service-role writes.
      // The enriched prompt belongs to the workflow input, not this immutable column.
      .update({ details: { ...details, whatsapp_media: media } })
      .eq('id', scope.userMessageLogId).eq('instance_id', scope.instanceId)
      .eq('site_id', scope.siteId).eq('user_id', scope.userId)
      .eq('log_type', 'user_action').eq('trusted_user_action', true)
      .eq('details->>message_sid', scope.messageSid)
      .eq('details', observed).select('id').maybeSingle();
    if (saveError) throw new Error('Failed to finalize admitted WhatsApp message');
    if (saved?.id === scope.userMessageLogId) return true;
  }
  throw new Error('Concurrent Gear finalization; retry preparation');
}

/** The current attachment and an explicit quote carry their own verified status.
 * An unquoted turn must not inherit a stale upload failure as a current blocker. */
export const WHATSAPP_MEDIA_SCOPE_INSTRUCTION = 'Attachment status applies only to the exact message or quoted attachment. ' +
  'Answer unrelated text normally. For an ambiguous unquoted media reference, ask the user to quote or resend the intended attachment. ' +
  'Do not infer its contents, substitute a recent asset, or treat a historical pending marker as a live upload. ' +
  'A retry request alone does not confirm that an earlier purchase, payment or send had no effect.';