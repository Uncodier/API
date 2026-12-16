import { supabaseAdmin } from '@/lib/database/supabase-client';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { invalidRecordArguments, recordReadBounds, recordReadInput } from '../read-input';

const model = 'openai/text-embedding-3-small'; // Same space as record writes and record-embedding-worker.
const dimensions = 1536;

const readHelp = 'Use only top-level list/search filters: category_name (exact name) OR category_id (UUID), record_id (UUID), status, title, data_filter (JSON object), limit (1-100), offset (nonnegative integer). Use query only with search.';

/** Caller binds the site; model input never supplies or overrides it. */
export async function getRecordsCore(siteId: string, raw: unknown) {
  const parsed = recordReadInput.safeParse(raw);
  if (!parsed.success) {
    if (parsed.error.issues.some(i => i.path[0] === 'query')) {
      return invalidRecordArguments(`Search requires a nonblank query of at most ${recordReadBounds.query} characters. To list by category alone, use list without query.`);
    }
    return invalidRecordArguments(readHelp);
  }
  const args = parsed.data;
  if (args.category_name && args.category_id) return invalidRecordArguments('Use either category_name or category_id, not both.');

  let queryVector: string | null = null;
  if (args.action === 'search') {
    try {
      const result = await EmbeddingsService.generateEmbeddings(args.query, model, dimensions, { timeout: 8000 });
      const vector = result.embeddings[0];
      if (result.model !== model || !Array.isArray(vector) || vector.length !== dimensions ||
          !vector.every(Number.isFinite) || !vector.some(value => value !== 0)) throw new Error('Invalid record query embedding');
      queryVector = JSON.stringify(vector);
    } catch (error) {
      if (error instanceof Error && error.name === 'OpenRouterBillingError') throw error;
      return { success: false, code: 'RECORD_SEARCH_UNAVAILABLE',
        error: 'Semantic record search is unavailable. No records were searched. Do not report zero matches or drop the requested filters.' };
    }
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('assistant_read_records', {
      p_site_id: siteId, p_category_id: args.category_id ?? null, p_category_name: args.category_name ?? null,
      p_record_id: args.record_id ?? null, p_status: args.status ?? null, p_title: args.title ?? null,
      p_data_filter: args.data_filter ?? null, p_query_embedding: queryVector,
      p_limit: args.limit ?? (args.action === 'search' ? 10 : 50), p_offset: args.offset,
    });
    if (!error && (data?.success === false || (data?.success === true &&
        Array.isArray(data.data?.records) && Number.isSafeInteger(data.data.total) && data.data.total >= 0))) return data;
  } catch { /* A read transport failure is not evidence of zero matches. */ }
  return { success: false, code: 'RECORD_READ_UNAVAILABLE', error: 'Could not read the requested records. This is not an empty result.' };
}