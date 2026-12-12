import { createHash, randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { listRecordNodesCore, updateRecordNodeCore } from '../diagram/core';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn() } }));

const site_id = randomUUID(), record_id = randomUUID(), node_id = randomUUID();
const scope = { site_id, record_id };
const edit = { ...scope, node_id, revision: 4, content: '## Revised\n' };
const parent = { title: 'Document', category: { name: 'Reports' } };
const head = { revision: 4, viewport: { x: 3, y: 10, zoom: 0.7, background: 'rows' } };
const first = { id: node_id, kind: 'note', title: 'Highlights', content: 'old', metadata: {
  visual: { color: 'blue' }, attachments: [{ name: 'Map', mimeType: 'image/png', kind: 'image', url: 'https://example.test/map' }],
}, position_x: 12, position_y: -4, embedding_source_hash: null };
const second = { ...first, id: randomUUID(), embedding_source_hash: 'existing' };
const edge = { id: randomUUID(), source_node_id: first.id, target_node_id: second.id, relation_type: 'supports', label: null, metadata: { targetPort: 'left' } };

// Each scripted response is consumed by one real query builder chain. Check
// filters separately so a fake returning the fixture cannot mask scope loss.
function read(table: string, data: unknown, count = Array.isArray(data) ? data.length : null) {
  const response = { data, count, error: null };
  const query = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), is: jest.fn().mockReturnThis(),
    order: jest.fn().mockReturnThis(), limit: jest.fn().mockResolvedValue(response), maybeSingle: jest.fn().mockResolvedValue(response) };
  jest.mocked(supabaseAdmin.from).mockImplementationOnce(name => {
    expect(name).toBe(table);
    return query as never;
  });
  return query;
}
function graph(options: { nodes?: typeof first[]; nodeCount?: number; edgeCount?: number } = {}) {
  return [read('records', parent), read('record_diagrams', head),
    read('record_diagram_nodes', options.nodes ?? [first, second], options.nodeCount),
    read('record_diagram_edges', [edge], options.edgeCount)];
}
beforeEach(() => jest.resetAllMocks());

it('reads only public node fields, scoped to the active record, site and optional node', async () => {
  const p = read('records', parent), h = read('record_diagrams', head), n = read('record_diagram_nodes', [first]);
  read('record_diagrams', head); read('records', parent);
  expect(await listRecordNodesCore({ ...scope, action: 'list_nodes', node_id })).toEqual({ success: true, data: {
    record_id, revision: 4, nodes: [{ id: node_id, kind: 'note', title: 'Highlights', content: 'old' }],
  } });
  expect(p.eq.mock.calls).toEqual([['site_id', site_id], ['id', record_id]]);
  expect(p.is).toHaveBeenCalledWith('deleted_at', null);
  expect(h.eq.mock.calls).toEqual([['site_id', site_id], ['record_id', record_id]]);
  expect(n.eq.mock.calls).toEqual([...h.eq.mock.calls, ['id', node_id]]);
  expect(n.select).toHaveBeenCalledWith('id,kind,title,content', { count: 'exact' });
});

it('distinguishes an empty canvas from a missing or trashed parent', async () => {
  read('records', parent); read('record_diagrams', null);
  expect(await listRecordNodesCore(scope)).toEqual({ success: true, data: { record_id, revision: 0, nodes: [] } });
  for (const operation of [listRecordNodesCore, updateRecordNodeCore]) {
    const p = read('records', null);
    await expect(operation(operation === listRecordNodesCore ? scope : edit)).rejects.toThrow('Record unavailable');
    expect(p.eq.mock.calls).toEqual([['site_id', site_id], ['id', record_id]]);
    expect(p.is).toHaveBeenCalledWith('deleted_at', null);
  }
  expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
});

it.each(['## Revised\n', ''])('saves only the targeted body and its semantic hash through the editor transaction', async content => {
  const [p, ...children] = graph();
  jest.mocked(supabaseAdmin.rpc).mockResolvedValueOnce({ data: [{ revision: 5 }], error: null } as never);
  expect(await updateRecordNodeCore({ ...edit, content, action: 'update_node' })).toEqual({ success: true, data: { record_id, node_id, revision: 5 } });
  expect(p.is).toHaveBeenCalledWith('deleted_at', null);
  expect(p.eq.mock.calls).toEqual([['site_id', site_id], ['id', record_id]]);
  children.forEach(q => expect(q.eq.mock.calls).toEqual([['site_id', site_id], ['record_id', record_id]]));
  const text = ['Record: Document', 'Category: Reports', 'Node type: Note', 'Title: Highlights',
    ...(content ? [`Content:\n${content.trim()}`] : []), 'Attachments: Map (image/png)'].join('\n');
  expect(supabaseAdmin.rpc).toHaveBeenCalledWith('save_record_diagram', { p_record_id: record_id, p_expected_revision: 4,
    p_viewport: head.viewport, p_edges: [edge], p_nodes: [{ ...first, content, embedding_source_hash: createHash('sha256').update(text).digest('hex') }, second] });
});

it('does not replace a diagram from a truncated or missing selection', async () => {
  for (const partial of [{ nodeCount: 3 }, { edgeCount: 2 }]) {
    graph(partial);
    await expect(updateRecordNodeCore(edit)).rejects.toThrow('Incomplete diagram');
  }
  graph();
  await expect(updateRecordNodeCore({ ...edit, node_id: randomUUID() })).rejects.toThrow('Node not found');
  expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
});

it('rejects stale revisions on read, before mutation, and at commit; never retries', async () => {
  read('records', parent); read('record_diagrams', head); read('record_diagram_nodes', [first]);
  read('record_diagrams', { ...head, revision: 5 });
  const conflict = { success: false, code: 'revision_conflict', error: expect.stringContaining('List the nodes again') };
  expect(await listRecordNodesCore(scope)).toEqual(conflict);
  read('records', parent); read('record_diagrams', head);
  expect(await updateRecordNodeCore({ ...edit, revision: 3 })).toEqual(conflict);
  expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  graph();
  jest.mocked(supabaseAdmin.rpc).mockResolvedValueOnce({ data: null, error: { code: '40001' } } as never);
  expect(await updateRecordNodeCore(edit)).toEqual(conflict);
  expect(supabaseAdmin.rpc).toHaveBeenCalledTimes(1);
});

it('requires valid identifiers, content and an exact nonnegative revision; no arbitrary patches', async () => {
  for (const invalid of [{ site_id: undefined }, { record_id: '' }, { node_id: 'bad' }, { revision: undefined },
    { revision: -1 }, { revision: 0.5 }, { content: undefined }, { content: 'a'.repeat(12_001) }, { metadata: {} }]) {
    await expect(updateRecordNodeCore({ ...edit, ...invalid })).rejects.toThrow();
  }
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
  expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
});