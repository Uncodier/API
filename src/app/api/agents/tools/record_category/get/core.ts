import { supabaseAdmin } from '@/lib/database/supabase-client';
import { z } from 'zod';

const GetRecordCategoriesSchema = z.object({
  action: z.literal('list'),
  thought_process: z.string().optional(),
  category_id: z.string().uuid().optional(),
  parent_category_id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(512).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).max(2_147_483_647).default(0),
}).strict();

export async function getRecordCategoriesCore(siteId: string, params: unknown) {
  const parsed = GetRecordCategoriesSchema.safeParse(params);
  if (!parsed.success) return { success: false, code: 'INVALID_TOOL_ARGUMENTS', executed: false, effectStarted: false,
    recovery: { action: 'fix_arguments' }, error: 'Category list accepts name (partial), category_id or parent_category_id (UUIDs), limit (1-100) and offset (nonnegative integer). Use record.list to find records.' };
  const validated = parsed.data;

  let query = supabaseAdmin
    .from('record_categories')
    .select('*', { count: 'exact' })
    .eq('site_id', siteId)
    .is('deleted_at', null);

  if (validated.category_id) {
    query = query.eq('id', validated.category_id);
  }
  if (validated.name) {
    // PostgreSQL regex in literal mode, without LIKE/PostgREST wildcard expansion.
    query = query.regexIMatch('name', `***=${validated.name}`);
  }
  if (validated.parent_category_id) query = query.eq('parent_category_id', validated.parent_category_id);

  query = query.order('name').order('id').range(validated.offset, validated.offset + validated.limit - 1);

  const { data, error, count } = await query;

  if (error || count === null || !data) {
    return { success: false, code: 'RECORD_CATEGORY_READ_UNAVAILABLE', error: 'Could not list the requested categories.' };
  }

  return { success: true, data: { categories: data, total: count } };
}
