import { randomUUID } from 'node:crypto';
import { saveMetaHistory } from '../save-history';
import { supabaseAdmin } from '@/lib/database/supabase-server';

jest.mock('@/lib/database/supabase-server', () => ({ supabaseAdmin: { from: jest.fn() } }));
const site = randomUUID(), numberId = '123456789012345', from = '15555550123';
const inbound = { type: 'text', id: 'provider-id', text: { body: 'Question' } };
const rows = new Map<string, Map<string, Record<string, any>>>();
const filters: string[][] = [];
beforeEach(() => {
  rows.clear(); filters.length = 0;
  jest.mocked(supabaseAdmin.from).mockImplementation(((name: string) => {
    if (name !== 'conversations' && name !== 'messages') throw new Error('Unexpected write target');
    if (!rows.has(name)) rows.set(name, new Map());
    const table = rows.get(name)!;
    const clauses: [string,string][] = [];
    const query = { select: () => query, eq: (key: string, value: string) => { clauses.push([key, value]); return query; },
      upsert: async (row: Record<string, any>, options: unknown) => {
        expect(options).toEqual({ onConflict: 'id', ignoreDuplicates: true });
        if (!table.has(row.id)) table.set(row.id, row);
        return { error: null };
      }, maybeSingle: async () => {
        filters.push(clauses.map(([key]) => key));
        const data = [...table.values()].find(row => clauses.every(([key, val]) => {
          const [col,prop] = key.split('->>'); return (prop ? row[col]?.[prop] : row[col]) === val;
        }));
        return { data, error: null };
      } };
    return query;
  }) as any);
});
it('writes user-only history once per verified project/number/contact and provider message', async () => {
  for (const s of [site, site, randomUUID()]) await saveMetaHistory(inbound, from, numberId, s);
  expect(rows.get('conversations')?.size).toBe(2);
  expect(rows.get('messages')?.size).toBe(2);
  for (const row of rows.get('messages')!.values()) {
    expect(row).toMatchObject({ role: 'user', content: 'Question', custom_data: { automation_suppressed: true } });
    expect(row).not.toHaveProperty('agent_id');
  }
  expect(filters[0]).toEqual(['id', 'site_id', 'channel', 'custom_data->>source', 'custom_data->>number_id', 'custom_data->>whatsapp_phone']);
});
it('a duplicate thread key cannot authorize writing into a different tenant', async () => {
  await saveMetaHistory(inbound, from, numberId, site);
  for (const row of rows.get('conversations')!.values()) row.site_id = randomUUID();
  await expect(saveMetaHistory({ ...inbound, id: 'different-id' }, from, numberId, site)).rejects.toThrow('scope');
  expect(rows.get('messages')!.size).toBe(1);
});
it('an existing mismatched message is never adopted or overwritten', async () => {
  await saveMetaHistory(inbound, from, numberId, site);
  await expect(saveMetaHistory({ ...inbound, text: { body: 'different' } }, from, numberId, site)).rejects.toThrow('scope');
  expect([...rows.get('messages')!.values()][0].content).toBe('Question');
});
