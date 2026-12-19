import { randomUUID } from 'node:crypto';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { recordTool } from '../../record/assistantProtocol';
import { routeTools } from '../assistantProtocol';
import { loadToolScreenAccess } from '../screen-access';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn(), from: jest.fn() } }));
jest.mock('@/lib/services/embeddings-service', () => ({ EmbeddingsService: { generateEmbeddings: jest.fn() } }));
jest.mock('@/lib/services/workflow-robot/dispatch', () => ({ fireWorkflowDispatch: jest.fn() }));
jest.mock('../screen-access', () => ({ ...jest.requireActual('../screen-access'), loadToolScreenAccess: jest.fn() }));

const scope = { siteId: randomUUID(), userId: randomUUID() };
const record = recordTool(scope.siteId, scope.userId);
const dispatch = jest.spyOn(record, 'execute');
const other = { name: 'record_category', description: 'List record categories', parameters: {}, execute: jest.fn() };
const [router] = routeTools([record, other], scope);
const access = jest.mocked(loadToolScreenAccess);
const rpc = jest.mocked(supabaseAdmin.rpc);
const call = (args: unknown, outer: object = {}) => router.execute({ action: 'call', name: 'record', args, ...outer });

beforeEach(() => {
  jest.clearAllMocks();
  access.mockResolvedValue({ isAdmin: true, isSiteOwner: true, blockedScreens: [] });
});

it('publishes create requirements and rejects the missing category before dispatch, including a later bulk item', async () => {
  const category_id = randomUUID();
  const ad = { title: 'Ad', content: 'Pay once.' };
  const description = await router.execute({ action: 'describe', name: 'record' });
  expect(description.parameters.required).toEqual(['action']);
  const validate = new AjvJsonSchemaValidator().getValidator(description.parameters);
  expect(validate({ action: 'list' }).valid).toBe(true);
  expect(validate({ action: 'update', record_id: randomUUID(), content: 'Edit' }).valid).toBe(true);
  expect(validate({ action: 'bulk_create', items: [{ ...ad, category_id }] }).valid).toBe(true);
  expect(description.parameters.allOf).toEqual(expect.arrayContaining([
    expect.objectContaining({ if: expect.objectContaining({ properties: { action: { const: 'create' } } }),
      then: { required: ['title', 'category_id'] } }),
  ]));
  for (const [args, path] of [
    [{ action: 'create', ...ad }, 'arguments.category_id'],
    [{ action: 'bulk_create', category_id, items: [{ ...ad, category_id }, ad] }, 'arguments.items[1].category_id'],
  ] as const) {
    expect(validate(args).valid).toBe(false);
    const result = await call(JSON.stringify(args));
    expect(result).toMatchObject({ code: 'INVALID_TOOL_ARGUMENTS', success: false, executed: false, effectStarted: false,
      automatic_retry: false, argument_issue: { path, rule: 'required' },
      recovery: { action: 'fix_arguments', message: expect.stringContaining('record_category.list') } });
    expect(result).not.toHaveProperty('corrections');
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
  expect(EmbeddingsService.generateEmbeddings).not.toHaveBeenCalled();

  const row = { id: randomUUID(), site_id: scope.siteId };
  const chain = { insert: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(), single: jest.fn().mockResolvedValue({ data: row }) };
  jest.mocked(supabaseAdmin.from).mockReturnValueOnce(chain as never);
  jest.mocked(EmbeddingsService.generateEmbeddings).mockResolvedValueOnce({ embeddings: [], model: 'offline' });
  expect(await call({ action: 'create', ...ad, category_id })).toMatchObject({ success: true, result: { data: row } });
  expect(chain.insert).toHaveBeenCalledWith(expect.objectContaining({ category_id, description: ad.content, status: 'draft' }));
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('does not recast a lost write acknowledgement as an argument correction', async () => {
  const insert = jest.fn().mockReturnThis();
  const chain = { insert, select: jest.fn().mockReturnThis(), single: jest.fn().mockRejectedValue(new Error('No acknowledgement')) };
  jest.mocked(supabaseAdmin.from).mockReturnValueOnce(chain as never);
  jest.mocked(EmbeddingsService.generateEmbeddings).mockResolvedValueOnce({ embeddings: [], model: 'offline' });
  const result = await call({ action: 'create', title: 'Ad', category_id: randomUUID() });
  expect(result).toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN', automatic_retry: false, recovery: { action: 'reconcile' } });
  expect(result).not.toHaveProperty('executed');
  expect(insert).toHaveBeenCalledTimes(1);
});

it.each(['list', 'search'])('rejects misplaced outer fields on record.%s without exposing keys or values', async action => {
  const marker = randomUUID();
  const args = action === 'list' ? { action } : JSON.stringify({ action, query: 'renewals' });
  for (const outer of [{ category: 'Facturas' }, { query: marker }, { category_name: marker },
    { data_filter: { period: marker } }, { filters: { status: marker } }, { offset: 0 }, { [marker]: marker }]) {
    const result = await call(args, outer);
    expect(result).toMatchObject({ success: false, name: 'record', code: 'INVALID_TOOL_ARGUMENTS',
      executed: false, effectStarted: false, automatic_retry: false,
      recovery: { action: 'fix_arguments', message: expect.stringMatching(/JSON.*args/i) } });
    expect(JSON.stringify(result)).not.toContain(marker);
    expect(JSON.stringify(result)).not.toContain('Facturas');
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(EmbeddingsService.generateEmbeddings).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});

it.each(['json', 'object'])('forwards only inner record filters from the %s wire form', async wire => {
  const args = { action: 'list', category_name: 'Facturas', data_filter: { period: 'Q3' } };
  const page = { success: true, data: { records: [], total: 0 } };
  rpc.mockResolvedValueOnce({ data: page, error: null } as never);
  const result = await call(wire === 'json' ? JSON.stringify(args) : args, {
    thought_process: 'List invoices', screen: 'records', site_id: scope.siteId, command_id: randomUUID(),
  });
  expect(result).toMatchObject({ success: true, name: 'record', result: page });
  expect(dispatch.mock.calls).toEqual([[args]]);
  expect(rpc.mock.calls).toEqual([['assistant_read_records', expect.objectContaining({
    p_site_id: scope.siteId, p_category_name: 'Facturas', p_data_filter: { period: 'Q3' },
  })]]);
  expect(EmbeddingsService.generateEmbeddings).not.toHaveBeenCalled();
});

it('checks both screen and argument scope before offering input corrections', async () => {
  access.mockResolvedValueOnce(null);
  for (const args of [{ action: 'list' }, { action: 'list', site_id: randomUUID() }]) {
    const denied = await call(args, { category: 'Facturas' });
    expect(denied).toMatchObject({ success: false, code: 'TOOL_SCREEN_ACCESS_DENIED', executed: false });
    expect(denied).not.toHaveProperty('recovery');
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalled();
});

it('keeps discovery filters and unrelated native calls unchanged', async () => {
  const found = await router.execute({ action: 'search', query: 'record', category: 'content' });
  expect(found.tools).toEqual([expect.objectContaining({ name: 'record', parameters: expect.objectContaining({
    properties: expect.objectContaining({ category_name: expect.any(Object), query: expect.any(Object) }),
  }) })]);
  expect(dispatch).not.toHaveBeenCalled();
  other.execute.mockResolvedValueOnce({ success: true });
  const args = { action: 'list' };
  expect(await router.execute({ action: 'call', name: other.name, args, category: 'content' })).toMatchObject({ success: true });
  expect(other.execute).toHaveBeenCalledWith(args);
});