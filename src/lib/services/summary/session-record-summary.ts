import { z } from 'zod';
import { assistantUserDatabase } from '@/lib/security/assistant-instance-access';
import type { ToolRequestPrincipal } from '@/lib/security/tool-request-principal';
import { SummaryGenerationService, type SummaryResult } from './SummaryGenerationService';

const document = z.object({ id:z.string().uuid(), site_id:z.string().uuid(), updated_at:z.string().min(1),
  title:z.string(), description:z.string().nullable(), data:z.record(z.unknown()).nullable() });
const unavailable = { success:false, error:'Record unavailable', status:404 };

/** This HTTP path has no service-role fallback, shared cache, or related-entity expansion. */
export async function summarizeSessionRecord(request: Request, principal: ToolRequestPrincipal, siteId: string, id: string): Promise<SummaryResult> {
  if (!principal.userSession || !principal.userId || principal.internal) return { success:false, status:403, error:'User session required' };
  const db = assistantUserDatabase(request);
  const read = () => db.from('records').select('id,site_id,updated_at,title,description,data')
    .eq('id',id).eq('site_id',siteId).is('deleted_at',null).abortSignal(AbortSignal.timeout(5000)).maybeSingle();
  const first = await read();
  const row = document.safeParse(first.data);
  if (first.error || !row.success || row.data.id !== id || row.data.site_id !== siteId) return unavailable;
  const text = [row.data.title,row.data.description,...Object.entries(row.data.data ?? {}).flatMap(([k,v]) =>
    typeof v === 'string' || typeof v === 'number' ? [`${k}: ${v}`] : [])].filter(Boolean).join('\n');
  if (text.length > 100000) return { success:false,status:413,error:'Record is too large to summarize' };
  const result = await SummaryGenerationService.summarize({ text, site_id:siteId });
  if (!result.success) return { success:false,error:'Summary unavailable',status:502 };
  // Generation may take minutes. Do not deliver a stale summary after a role
  // change, removal, Trash, or edit while the model was responding.
  const current = await db.from('records').select('id,site_id,updated_at').eq('id',id).eq('site_id',siteId)
    .is('deleted_at',null).abortSignal(AbortSignal.timeout(5000)).maybeSingle();
  if (current.error || current.data?.id !== id || current.data?.site_id !== siteId) return unavailable;
  if (current.data.updated_at !== row.data.updated_at) return { success:false, status:409, error:'Record changed; request a fresh summary' };
  return result;
}