import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { EmbeddingsService } from '@/lib/services/embeddings-service';
import { recordTool } from '../../record/assistantProtocol';
import { routeTools } from '../assistantProtocol';
import { loadToolScreenAccess } from '../screen-access';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn() } }));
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