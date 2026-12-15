import { createHash } from 'node:crypto';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-client';

// Internal, site-authorized callers only. The host binds site_id, never the model.
// These service-role operations do not establish an end user's RLS permissions.
const uuid = z.string().uuid().transform(id => id.toLowerCase());
const scope = z.object({ site_id: uuid, record_id: uuid });
const revision = z.number().int().nonnegative().safe();
const body = z.string().max(12_000);
const list = scope.extend({ node_id: uuid.optional(), action: z.literal('list_nodes').optional() }).strict();
const edit = scope.extend({ node_id: uuid, content: body, revision: revision.max(Number.MAX_SAFE_INTEGER - 1), action: z.literal('update_node').optional() }).strict();
// Pass opaque JSONB through unchanged (including editor extension keys).
const jsonObject = z.custom<Record<string, unknown>>(v => v !== null && typeof v === 'object' && !Array.isArray(v));
const node = z.object({ id: uuid, kind: z.string(), title: z.string(), content: body });
const storedNode = node.extend({ metadata: jsonObject, position_x: z.number().finite(), position_y: z.number().finite(), embedding_source_hash: z.string().nullable() });
const edge = z.object({ id: uuid, source_node_id: uuid, target_node_id: uuid, relation_type: z.string(), label: z.string().nullable(), metadata: jsonObject });
const header = z.object({ revision, viewport: jsonObject });
const record = z.object({ title: z.string(), category: z.object({ name: z.string() }).nullable() });
type Scope = z.infer<typeof scope>;

function conflict() {
  return { success: false, code: 'revision_conflict', error: 'Diagram revision conflict. List the nodes again before editing.' } as const;
}

async function activeRecord(s: Scope) {
  const { data, error } = await supabaseAdmin.from('records')
    .select('title,category:record_categories!records_category_site_fkey(name)')
    .eq('site_id', s.site_id).eq('id', s.record_id).is('deleted_at', null).maybeSingle();
  if (error || !data) throw new Error('Record unavailable');
  return record.parse(data);
}

async function readHeader(s: Scope) {
  const { data, error } = await supabaseAdmin.from('record_diagrams').select('revision,viewport')
    .eq('site_id', s.site_id).eq('record_id', s.record_id).maybeSingle();
  if (error) throw new Error('Could not read diagram');
  return data === null ? null : header.parse(data);
}

// PostgREST may cap results below the requested limit. save_record_diagram
// deletes omitted rows, so checking just array.length <= max is not sufficient.
function complete<T>(schema: z.ZodType<T>, result: { error: unknown; data: unknown; count: number | null }, max: number) {
  const { error, data, count } = result;
  if (error || !Array.isArray(data) || data.length !== count || count > max) throw new Error('Incomplete diagram');
  return z.array(schema).parse(data);
}

export async function listRecordNodesCore(params: unknown) {
  const s = list.parse(params);
  await activeRecord(s);
  const head = await readHeader(s);
  let nodes: z.infer<typeof node>[] = [];
  if (head) {
    let query = supabaseAdmin.from('record_diagram_nodes').select('id,kind,title,content', { count: 'exact' })
      .eq('site_id', s.site_id).eq('record_id', s.record_id);
    if (s.node_id) query = query.eq('id', s.node_id);
    nodes = complete(node, await query.order('id').limit(200), 200);
    if ((await readHeader(s))?.revision !== head.revision) return conflict();
    await activeRecord(s); // Don't release retained content after a concurrent trash.
  }
  if (s.node_id && !nodes.length) throw new Error('Node not found');
  return { success: true as const, data: { record_id: s.record_id, revision: head?.revision ?? 0, nodes } };
}

// Matches market-fit/app/records/lib/record-diagram.ts:buildNodeEmbeddingText.
function sourceHash(parent: z.infer<typeof record>, n: z.infer<typeof storedNode>) {
  const attachments = z.array(z.object({ name: z.string(), mimeType: z.string(), kind: z.string() }))
    .optional().parse(n.metadata.attachments);
  const text = [
    `Record: ${parent.title.trim()}`, parent.category?.name ? `Category: ${parent.category.name.trim()}` : '',
    `Node type: ${n.kind.charAt(0).toUpperCase() + n.kind.slice(1)}`, `Title: ${n.title.trim()}`,
    n.content.trim() ? `Content:\n${n.content.trim()}` : '',
    attachments?.length ? `Attachments: ${attachments.map(a => `${a.name} (${a.mimeType || a.kind})`).join(', ')}` : '',
  ].filter(Boolean).join('\n');
  return createHash('sha256').update(text).digest('hex');
}

export async function updateRecordNodeCore(params: unknown) {
  const s = edit.parse(params);
  const parent = await activeRecord(s);
  const head = await readHeader(s);
  if (!head) throw new Error('Node not found');
  if (head.revision !== s.revision) return conflict();
  const [nodeRows, edgeRows] = await Promise.all([
    supabaseAdmin.from('record_diagram_nodes').select('id,kind,title,content,metadata,position_x,position_y,embedding_source_hash', { count: 'exact' })
      .eq('site_id', s.site_id).eq('record_id', s.record_id).order('id').limit(200),
    supabaseAdmin.from('record_diagram_edges').select('id,source_node_id,target_node_id,relation_type,label,metadata', { count: 'exact' })
      .eq('site_id', s.site_id).eq('record_id', s.record_id).order('id').limit(500),
  ]);
  const nodes = complete(storedNode, nodeRows, 200);
  const edges = complete(edge, edgeRows, 500);
  const target = nodes.find(n => n.id === s.node_id);
  if (!target) throw new Error('Node not found');
  target.content = s.content;
  target.embedding_source_hash = sourceHash(parent, target);
  // DB contract: immutable record id/site, trash guard, locked expected revision,
  // and embedding invalidation/job enqueue all belong to the editor save RPC.
  const { data, error } = await supabaseAdmin.rpc('save_record_diagram', {
    p_record_id: s.record_id, p_expected_revision: s.revision, p_viewport: head.viewport, p_nodes: nodes, p_edges: edges,
  });
  if (error?.code === '40001') return conflict();
  if (error || !Array.isArray(data) || data.length !== 1 || data[0]?.revision !== s.revision + 1) {
    throw new Error('Diagram save not confirmed. List nodes to verify before retrying.');
  }
  return { success: true as const, data: { record_id: s.record_id, node_id: s.node_id, revision: s.revision + 1 } };
}