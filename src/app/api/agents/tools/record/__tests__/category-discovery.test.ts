import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { recordCategoryTool } from '../../record_category/assistantProtocol';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));
const site = randomUUID();
const category = recordCategoryTool(site);

it('discovers candidates by literal partial name and parent inside the site, with a stable page and exact count', async () => {
  const parent = randomUUID(), row = { id: randomUUID(), name: 'Gastos *(Q3)_100%' };
  const query = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), is: jest.fn().mockReturnThis(), order: jest.fn().mockReturnThis(),
    regexIMatch: jest.fn().mockReturnThis(), range: jest.fn().mockResolvedValue({ data: [row], count: 3, error: null }) };
  jest.mocked(supabaseAdmin.from).mockReturnValueOnce(query as never);
  expect(await category.execute({ action: 'list', name: '*(Q3)_100%', parent_category_id: parent, limit: 1, offset: 1 }))
    .toEqual({ success: true, data: { categories: [row], total: 3 } });
  expect(query.select).toHaveBeenCalledWith('*', { count: 'exact' });
  expect(query.eq.mock.calls).toEqual([['site_id', site], ['parent_category_id', parent]]);
  expect(query.is).toHaveBeenCalledWith('deleted_at', null);
  expect(query.regexIMatch).toHaveBeenCalledWith('name', '***=*(Q3)_100%');
  expect(query.order.mock.calls).toEqual([['name'], ['id']]);
  expect(query.range).toHaveBeenCalledWith(1, 1);
});

it('does not list all categories when a record filter is used on the category tool', async () => {
  jest.clearAllMocks();
  expect(await category.execute({ action: 'list', category_name: 'Facturas' } as never))
    .toMatchObject({ success: false, code: 'INVALID_TOOL_ARGUMENTS' });
  expect(supabaseAdmin.from).not.toHaveBeenCalled();
});