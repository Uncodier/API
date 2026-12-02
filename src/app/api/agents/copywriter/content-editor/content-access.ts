import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { formatCampaignContext, formatSegmentContext } from '@/lib/helpers/content-context-helper';
import { recordRevision, type Revision } from './revision-history';

const uuid = z.string().uuid();
const preference = z.string().max(20_000).nullish();
export const editInput = z.object({
  contentId: uuid, siteId: uuid, userId: uuid.nullish(), agent_id: uuid.nullish(),
  segmentId: uuid.nullish(), campaignId: uuid.nullish(),
  quickAction: z.enum(['improve', 'expand', 'style', 'summarize']).nullish(),
  styleControls: z.object({
    tone: z.enum(['formal', 'neutral', 'friendly']).optional(),
    complexity: z.enum(['simple', 'moderate', 'advanced']).optional(),
    creativity: z.enum(['factual', 'balanced', 'creative']).optional(),
    persuasiveness: z.enum(['informative', 'balanced', 'persuasive']).optional(),
    targetAudience: z.enum(['mixed', 'specific']).optional(),
    engagement: z.enum(['professional', 'balanced', 'engaging']).optional(),
    size: z.enum(['short', 'medium', 'long']).optional(),
  }).nullish(),
  whatImGoodAt: preference, topicsImInterestedIn: preference, topicsToAvoid: preference, aiPrompt: preference,
});

type ContentSnapshot = Revision & {
  id: string; site_id: string; updated_at: string | null; command_id: string | null; instructions: string | null;
  type: string; segment_id: string | null; campaign_id: string | null;
};

export function editFailure(status: number, code: string, message: string) {
  return Response.json({ success: false, error: { code, message } }, { status });
}

export async function authorizeContentEdit(request: Request, input: z.infer<typeof editInput>) {
  const authorization = request.headers.get('authorization');
  if (request.headers.has('x-api-key') || !authorization?.startsWith('Bearer ')) {
    return editFailure(401, 'AUTH_REQUIRED', 'A signed-in workspace user is required.');
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return unavailable();
  const db = createClient(url, key, { global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false } });
  const { data: { user }, error: authError } = await db.auth.getUser(authorization.slice(7));
  if (authError || !user || user.role !== 'authenticated' || user.is_anonymous !== false) {
    return editFailure(401, 'AUTH_REQUIRED', 'A signed-in workspace user is required.');
  }
  if (input.userId && input.userId !== user.id) return forbidden();
  const [permission, restriction] = await Promise.all([
    db.rpc('user_can', { p_site_id: input.siteId, p_command: 'update' }),
    db.rpc('current_user_has_location_restrictions'),
  ]);
  if (permission.error || restriction.error) return unavailable();
  if (permission.data !== true || restriction.data !== false) return forbidden();
  const { data: row, error } = await db.from('content')
    .select('id,site_id,title,description,text,type,instructions,updated_at,command_id,segment_id,campaign_id')
    .eq('id', input.contentId).eq('site_id', input.siteId).maybeSingle();
  if (error) return unavailable();
  if (!row || row.id !== input.contentId || row.site_id !== input.siteId) {
    return editFailure(404, 'CONTENT_NOT_FOUND', 'The specified content does not exist.');
  }
  const content: ContentSnapshot = row;
  const segmentId = input.segmentId || content.segment_id;
  const campaignId = input.campaignId || content.campaign_id;
  const [segment, campaign, agent] = await Promise.all([
    segmentId ? db.from('segments').select('*').eq('id', segmentId).eq('site_id', row.site_id).maybeSingle() : null,
    campaignId ? db.from('campaigns').select('*').eq('id', campaignId).eq('site_id', row.site_id).maybeSingle() : null,
    input.agent_id ? db.from('agents').select('id').eq('id', input.agent_id).eq('site_id', row.site_id)
      .eq('status', 'active').maybeSingle() : null,
  ]);
  if (segment?.error || campaign?.error || agent?.error) return unavailable();
  if ((segment && !segment.data) || (campaign && !campaign.data) || (agent && !agent.data)) {
    return editFailure(404, 'CONTEXT_NOT_FOUND', 'The specified editing context is not available in this workspace.');
  }
  const additionalContext = [segment?.data?.is_active === true ? formatSegmentContext(segment.data) : '',
    campaign?.data ? formatCampaignContext(campaign.data) : ''].filter(Boolean).join('\n\n');
  return { db, content, userId: user.id, segmentId, campaignId, additionalContext };
}

function forbidden() { return editFailure(403, 'EDIT_FORBIDDEN', 'You do not have permission to edit this content.'); }
function unavailable() { return editFailure(503, 'CONTENT_UNAVAILABLE', 'Content editing is unavailable.'); }

export async function persistContentEdit(db: SupabaseClient, before: ContentSnapshot, after: Revision, commandId: string) {
  const instructions = recordRevision(before.instructions, before, after);
  let query = db.from('content').update({
    ...after, instructions, command_id: commandId, updated_at: new Date().toISOString(),
  }).eq('id', before.id).eq('site_id', before.site_id).eq('title', before.title);
  // Use the row timestamp for UI edits and command_id to exclude two AI writes
  // within the same millisecond. Never put long document text in URL filters.
  for (const field of ['updated_at', 'command_id'] as const) {
    const value = before[field];
    query = value === null ? query.is(field, null) : query.eq(field, value);
  }
  const { data, error } = await query.select('id').maybeSingle();
  if (error) return unavailable();
  if (data?.id !== before.id) {
    return editFailure(409, 'CONTENT_CHANGED', 'This content changed while it was being edited. Reload before retrying.');
  }
  return null;
}