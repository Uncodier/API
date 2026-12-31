import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { loadToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import { readAssignments, writeAssignments } from '@/lib/services/agents/mcp-assignments';
import { agentCatalog } from '@/lib/services/agents/mcp-catalog';
import { managedTools } from '@/lib/services/agents/managed-tools';
import { readCatalogJson, CatalogBodyTooLargeError } from '@/lib/services/catalog-search/request-body';

const uuid = z.string().uuid();
const patch = z.object({ changes: z.array(z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,99}$/), active: z.boolean(),
}).strict()).min(1).max(500) }).strict();
const headers = { 'Cache-Control': 'private, no-store' };
const failure = (status: number, message: string) => Response.json({ success: false, error: { message } }, { status, headers });
type Context = { params: Promise<{ id: string }> };

async function handle(request: Request, context: Context, save: boolean) {
  try {
    const params = new URL(request.url).searchParams;
    const siteId = params.get('site_id');
    const { id: agentId } = await context.params;
    if (!siteId || !uuid.safeParse(siteId).success || !uuid.safeParse(agentId).success || [...params].length !== 1) {
      return failure(400, 'Invalid agent or workspace.');
    }
    const auth = request.headers.get('authorization');
    if (!auth?.startsWith('Bearer ') || auth.length > 8192) return failure(401, 'Sign in required.');
    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(auth.slice(7));
    if (authError || user?.role !== 'authenticated' || user.is_anonymous !== false) return failure(401, 'Sign in required.');
    const access = await loadToolScreenAccess({ siteId, userId: user.id });
    if (!access?.isAdmin) return failure(403, 'Workspace administrator access required.');
    const agent = await supabaseAdmin.from('agents').select('id').eq('site_id', siteId).eq('id', agentId)
      .abortSignal(AbortSignal.timeout(5000)).maybeSingle();
    if (agent.error) throw new Error('Agent unavailable');
    if (!agent.data) return failure(404, 'Agent not found.');
    const scope = { siteId, agentId };
    const catalog = await agentCatalog();
    if (save) {
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return failure(415, 'JSON required.');
      const { changes } = patch.parse(await readCatalogJson(request, 65536));
      const allowed = new Set(catalog.map(t => t.name));
      if (!changes.every(({ name }) => allowed.delete(name))) return failure(400, 'Unknown or repeated tool.');
      await writeAssignments(scope, user.id, changes);
    }
    const enabled = new Set((await readAssignments(scope)).filter(row => row.active === true).map(row => row.tool_name));
    return Response.json({ success: true, tools: catalog.map(t => ({ ...t, active: enabled.has(t.name) })),
      ...(!save && { managedTools: managedTools(catalog) }) }, { headers });
  } catch (error) {
    if (error instanceof CatalogBodyTooLargeError) return failure(413, 'Request too large.');
    if (error instanceof SyntaxError || error instanceof z.ZodError) return failure(400, 'Invalid tool settings.');
    return failure(503, 'Agent tools are unavailable. Reload to verify your settings.');
  }
}

export function GET(request: Request, context: Context) { return handle(request, context, false); }
export function PATCH(request: Request, context: Context) { return handle(request, context, true); }