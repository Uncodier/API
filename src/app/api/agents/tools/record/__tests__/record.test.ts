import { randomUUID } from 'node:crypto';
import { recordTool } from '../assistantProtocol';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { fireWorkflowDispatch } from '@/lib/services/workflow-robot/dispatch';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn() } }));
jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: { generateEmbeddings: jest.fn() } }));
jest.mock('@/lib/services/workflow-robot/dispatch', () => ({ fireWorkflowDispatch: jest.fn() }));

const site = randomUUID();
const first = randomUUID();
const second = randomUUID();
const actor = randomUUID();
const tool = recordTool(site, actor);

function query(data: unknown, error: { message: string } | null = null) {
  const chain = {
    eq: jest.fn().mockReturnThis(), is: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
    update: jest.fn().mockReturnThis(), insert: jest.fn().mockReturnThis(),
    single: jest.fn().mockResolvedValue({ data, error }),
  };
  jest.mocked(supabaseAdmin.from).mockReturnValueOnce(chain as never);
  return chain;
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(EmbeddingsService.generateEmbeddings).mockResolvedValue({ embeddings: [] } as never);
});

it('updates native Markdown, not summary or dynamic fields; empty text deliberately clears it', async () => {
  const old = { id: first, site_id: site, title: 'Accelerator', summary: 'Short', data: { score: 1 } };
  for (const body of ['## Application\nCloses Friday', '']) {
    query(old);
    const write = query({ ...old, description: body });
    await tool.execute({ action: 'update', record_id: first, text: body });
    expect(write.update).toHaveBeenCalledWith({ description: body });
    expect(write.eq.mock.calls).toEqual([['id', first], ['site_id', site]]);
    expect(write.is).toHaveBeenCalledWith('deleted_at', null);
  }
  expect(EmbeddingsService.generateEmbeddings).toHaveBeenCalledTimes(2);
  expect(fireWorkflowDispatch).toHaveBeenCalledTimes(2);
});

it('preflights the entire batch before any effect', async () => {
  const valid = { record_id: first, content: 'body' };
  for (const items of [[], Array(26).fill(valid), [valid, valid], [valid, { record_id: second }],
    [valid, { record_id: second, text: 'body', description: 'different' }],
    [valid, { ...valid, record_id: second, site_id: randomUUID() }]]) {
    await expect(tool.execute({ action: 'bulk_update', items })).rejects.toThrow();
  }
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});

it('does not overwrite the parent document when a caller mistakenly targets a node via update', async () => {
  await expect(tool.execute({ action: 'update', record_id: first, node_id: second, content: 'Node' })).rejects.toThrow('update_node');
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});

it('keeps individual batch updates distinct and reports database failures per item', async () => {
  query(null);
  const missing = query(null, { message: 'Not found' });
  query(null);
  const present = query({ id: second, site_id: site });
  const result = await tool.execute({ action: 'bulk_update', items: [
    { record_id: first, content: 'First body' }, { record_id: second, description: 'Second body' },
  ] });
  expect(missing.update).toHaveBeenCalledWith({ description: 'First body' });
  expect(present.update).toHaveBeenCalledWith({ description: 'Second body' });
  expect(result).toEqual({ success: false, results: [
    { index: 0, record_id: first, success: false, error: expect.stringContaining('Not found') },
    { index: 1, record_id: second, success: true },
  ] });
  expect(fireWorkflowDispatch).toHaveBeenCalledTimes(1);
});

it('returns the created IDs and uses the trusted site for each insert', async () => {
  const create = query({ id: first, site_id: site });
  expect(await tool.execute({ action: 'bulk_create', items: [{ title: 'First', content: 'Body' }] }))
    .toEqual({ success: true, results: [{ index: 0, record_id: first, success: true }] });
  expect(create.insert).toHaveBeenCalledWith({ title: 'First', description: 'Body', site_id: site, created_by_user_id: actor, status: 'draft', data: {}, relations: {} });
});

it('requires explicit IDs for bulk delete; no filter-based deletion', async () => {
  await expect(tool.execute({ action: 'bulk_delete', items: [{ category_id: first }] })).rejects.toThrow();
  expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
  const result = await tool.execute({action:'bulk_delete',items:[{record_id:first},{record_id:second}]});
  expect(result).toMatchObject({success:false,executed:false,results:[{record_id:first,confirmation:`Confirm trash ${first} in ${site}`},{record_id:second}]});
  expect(await tool.execute({action:'delete',record_id:first})).toMatchObject({success:false,executed:false,code:'RECORD_TRASH_CONFIRMATION_REQUIRED'});
  expect(supabaseAdmin.rpc).not.toHaveBeenCalled(); expect(fireWorkflowDispatch).not.toHaveBeenCalled();
});
