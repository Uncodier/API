import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { recordTool, type RecordToolParams } from '../assistantProtocol';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn(), from: jest.fn() } }));
jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: { generateEmbeddings: jest.fn() } }));
jest.mock('@/lib/services/workflow-robot/dispatch', () => ({ fireWorkflowDispatch: jest.fn() }));

const site = randomUUID(), actor = randomUUID(), recordId = randomUUID(), categoryId = randomUUID();
const tool = recordTool(site, actor);
const rpc = jest.mocked(supabaseAdmin.rpc);
const embed = jest.mocked(EmbeddingsService.generateEmbeddings);
const model = 'openai/text-embedding-3-small';
const vector = [-0.125, ...Array<number>(1534).fill(0), 0.5];
const noFilters = {
  p_site_id: site, p_category_id: null, p_category_name: null, p_record_id: null,
  p_status: null, p_title: null, p_data_filter: null, p_query_embedding: null,
};
const invalid = { success: false, code: 'INVALID_TOOL_ARGUMENTS' };

// The tool receives JSON at runtime, including inputs its TypeScript signature excludes.
function executeRaw(args: unknown, target = tool) {
  return target.execute(args as RecordToolParams);
}
function reply(data: unknown) {
  rpc.mockResolvedValueOnce({ data, error: null } as never);
}
function expectNoIO() {
  expect(embed).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
}
beforeEach(() => {
  jest.resetAllMocks();
  embed.mockResolvedValue({ model, embeddings: [vector] });
});

it('advertises list, semantic search and their inputs to the assistant', () => {
  expect(tool.parameters.properties).toMatchObject({
    action: { enum: expect.arrayContaining(['list', 'search']) }, query: { type: 'string' },
    category_id: { type: 'string' }, category_name: { type: 'string' }, data_filter: { type: 'object' },
  });
  expect(tool.parameters.required).not.toContain('query');
});

it.each([
  { args: { action: 'list' as const }, limit: 50 },
  { args: { action: 'search' as const, query: 'renewals' }, limit: 10 },
])('$args.action uses the trusted site and default pagination with no filters', async ({ args, limit }) => {
  const page = { success: true, data: { records: [], total: 0, limit, offset: 0 } };
  reply(page);
  await expect(tool.execute(args)).resolves.toEqual(page);
  expect(rpc.mock.calls).toEqual([['assistant_read_records', {
    ...noFilters, p_limit: limit, p_offset: 0, p_query_embedding: args.action === 'search' ? JSON.stringify(vector) : null,
  }]]);
  expect(embed).toHaveBeenCalledTimes(args.action === 'search' ? 1 : 0);
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});

it('lists with literal filters intact and forwards the SQL page rather than counting its rows', async () => {
  const category_name = 'Partners_100% (EMEA)', title = '50%_off';
  const data_filter = { region: 'Europe', terms: { year: 2026 }, tags: ['new'] };
  const page = { success: true, data: { records: [{ id: recordId, title }], total: 17, limit: 1, offset: 3 } };
  reply(page);
  await expect(tool.execute({ action: 'list', category_name, title, status: 'active', data_filter, limit: 1, offset: 3 }))
    .resolves.toEqual(page);
  expect(rpc.mock.calls).toEqual([['assistant_read_records', {
    ...noFilters, p_category_name: category_name, p_title: title, p_status: 'active',
    p_data_filter: data_filter, p_limit: 1, p_offset: 3,
  }]]);
  expect(embed).not.toHaveBeenCalled();
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});

it('searches a 2000-character query with the canonical vector and the same structured filters', async () => {
  const query = 'q'.repeat(2000);
  const page = { success: true, data: { records: [{ id: recordId, similarity: .82 }], total: 1, limit: 100, offset: 0 } };
  reply(page);
  await expect(tool.execute({ action: 'search', query, category_id: categoryId, record_id: recordId,
    title: 'Case_A%', status: 'active', data_filter: { enrolled: false }, limit: 100, offset: 0 })).resolves.toEqual(page);
  expect(embed).toHaveBeenCalledTimes(1);
  expect(embed.mock.calls[0].slice(0, 3)).toEqual([query, model, 1536]);
  expect(rpc.mock.calls).toEqual([['assistant_read_records', {
    ...noFilters, p_category_id: categoryId, p_record_id: recordId, p_status: 'active', p_title: 'Case_A%',
    p_data_filter: { enrolled: false }, p_query_embedding: JSON.stringify(vector), p_limit: 100, p_offset: 0,
  }]]);
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});

it.each([
  { action: 'list' as const, error: { success: false, code: 'RECORD_CATEGORY_NOT_FOUND', error: 'Unknown category' } },
  { action: 'search' as const, error: { success: false, code: 'RECORD_CATEGORY_AMBIGUOUS', error: 'Choose a category ID',
    candidates: [{ id: categoryId, name: 'Programs' }, { id: randomUUID(), name: 'Programs' }] } },
])('$action forwards $error.code unchanged and does not retry without the category', async ({ action, error }) => {
  reply(error);
  const args = action === 'search' ? { action, query: 'renewals' } : { action };
  await expect(tool.execute({ ...args, category_name: 'Programs', limit: 10, offset: 0 })).resolves.toEqual(error);
  expect(rpc.mock.calls).toEqual([['assistant_read_records', {
    ...noFilters, p_category_name: 'Programs', p_query_embedding: action === 'search' ? JSON.stringify(vector) : null,
    p_limit: 10, p_offset: 0,
  }]]);
  expect(embed).toHaveBeenCalledTimes(action === 'search' ? 1 : 0);
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});

it.each([
  ['returned error', () => rpc.mockResolvedValueOnce({ data: null, error: { message: 'Read failed' } } as never)],
  ['transport error', () => rpc.mockRejectedValueOnce(new Error('Read failed'))],
  ['incomplete success', () => reply({ success: true })],
] as const)('reports an RPC %s as unavailable, not an empty or unfiltered list', async (_case, setup) => {
  setup();
  await expect(tool.execute({ action: 'list', category_id: categoryId })).resolves.toMatchObject({
    success: false, code: 'RECORD_READ_UNAVAILABLE', error: expect.stringMatching(/\S/),
  });
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(embed).not.toHaveBeenCalled();
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});

describe.each(['list', 'search'] as const)('%s input validation', action => {
  const base = action === 'search' ? { action, query: 'renewals' } : { action };
  it('rejects a category name in category_id and points to category_name', async () => {
    await expect(executeRaw({ ...base, category_id: 'Venture Programs' })).resolves.toMatchObject({
      ...invalid, error: expect.stringMatching(/category_name/i),
    });
    expectNoIO();
  });

  it.each([
    { category_name: 'Programs', category_id: categoryId }, { record_id: 'not-a-uuid' },
    { category_name: 2 }, { title: false }, { status: {} },
    { data_filter: 'region=west' }, { data_filter: [] }, { data_filter: null },
    { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '5' },
    { offset: -1 }, { offset: .5 }, { offset: '1' },
    { site_id: randomUUID() }, { unrecognized_filter: true }, { data: { region: 'west' } },
    { content: 'body' }, { text: 'body' }, { description: 'body' }, { summary: 'overview' },
    { relations: {} }, { items: [] }, { node_id: randomUUID() }, { revision: 1 },
  ])('rejects %j before embedding or database I/O', async fields => {
    await expect(executeRaw({ ...base, ...fields })).resolves.toMatchObject(invalid);
    expectNoIO();
  });
});

it.each([
  ['list with query', { action: 'list', query: 'renewals' }],
  ['missing query', { action: 'search' }], ['blank query', { action: 'search', query: ' \t\n ' }],
  ['non-string query', { action: 'search', query: 42 }], ['oversized query', { action: 'search', query: 'q'.repeat(2001) }],
] as const)('rejects %s before I/O', async (_name, args) => {
  await expect(executeRaw(args)).resolves.toMatchObject(invalid);
  expectNoIO();
});

it.each([
  ['rejected request', () => embed.mockRejectedValueOnce(new Error('Provider unavailable'))],
  ['incompatible model', () => embed.mockResolvedValueOnce({ model: 'different-model', embeddings: [vector] })],
  ['wrong dimensions', () => embed.mockResolvedValueOnce({ model, embeddings: [[0.5]] })],
  ['nonfinite values', () => embed.mockResolvedValueOnce({ model, embeddings: [[NaN, ...vector.slice(1)]] })],
  ['missing vector', () => embed.mockResolvedValueOnce({ model, embeddings: [] })],
  ['zero vector', () => embed.mockResolvedValueOnce({ model, embeddings: [Array<number>(1536).fill(0)] })],
] as const)('returns an explicit search failure on %s; never falls back to list', async (_name, setup) => {
  setup();
  await expect(tool.execute({ action: 'search', query: 'renewals' })).resolves.toMatchObject({
    success: false, code: 'RECORD_SEARCH_UNAVAILABLE', error: expect.stringMatching(/\S/),
  });
  expect(embed).toHaveBeenCalledTimes(1);
  expect(rpc).not.toHaveBeenCalled();
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});

it('preserves a terminal billing error for the tool host and never attempts a record read', async () => {
  const billingError = Object.assign(new Error('Billing unconfirmed'), { name: 'OpenRouterBillingError' });
  embed.mockRejectedValueOnce(billingError);
  await expect(tool.execute({ action: 'search', query: 'renewals' })).rejects.toBe(billingError);
  expect(embed).toHaveBeenCalledTimes(1);
  expect(rpc).not.toHaveBeenCalled();
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});

it.each([
  { action: 'create', title: 'New document', category_id: categoryId, category_name: 'Programs' },
  { action: 'update', record_id: recordId, title: 'New title', query: 'find related records' },
  { action: 'delete', record_id: recordId, data_filter: { region: 'west' } },
  { action: 'bulk_create', items: [{ title: 'New document', category_id: categoryId }], data_filter: { region: 'west' } },
])('rejects a read-only field on an otherwise valid $action without starting a write', async args => {
  const beforeEffect = jest.fn().mockResolvedValue(undefined);
  for (const target of [tool, recordTool(site, actor, beforeEffect)]) {
    await expect(executeRaw(args, target)).resolves.toMatchObject(invalid);
  }
  expect(beforeEffect).not.toHaveBeenCalled();
  expectNoIO();
});