import { randomUUID } from 'node:crypto';
import { getAgentMemories } from '@/lib/services/agent-memory-tools-service';
import { supabaseAdmin } from '@/lib/database/supabase-client';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn() } }));

it('a site-scoped memory search reads saved notes only, never the Records catalog', async () => {
  const id = randomUUID();
  const query = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), order: jest.fn().mockReturnThis(),
    limit: jest.fn().mockResolvedValue({ data: [{ id, key: 'billing', type: 'assistant_note', data: { content: 'Pay invoices on Friday' } }] }) };
  jest.mocked(supabaseAdmin.from).mockReturnValue(query as never);
  expect(await getAgentMemories(randomUUID(), { site_id: randomUUID(), search_query: 'invoices' }))
    .toMatchObject({ success: true, memories: [{ id, type: 'assistant_note' }] });
  expect(jest.mocked(supabaseAdmin.from).mock.calls).toEqual([['agent_memories']]);
  expect(supabaseAdmin.rpc).not.toHaveBeenCalled();
});