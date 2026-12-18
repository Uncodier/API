import { randomBytes, randomUUID } from 'node:crypto';
import { readActiveWorkflowTurn, beginWorkflowTurn, settleWorkflowTurn, clearWorkflowTurn } from '../turn-checkpoint';
import { supabaseAdmin } from '@/lib/database/supabase-client';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn() } }));
const rpc = jest.mocked(supabaseAdmin.rpc);
const oldKey = process.env.ENCRYPTION_KEY;
beforeEach(() => { rpc.mockReset(); process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64'); });
afterEach(() => { if (oldKey === undefined) delete process.env.ENCRYPTION_KEY; else process.env.ENCRYPTION_KEY = oldKey; });

it('seals canonical history for storage and authenticates its step, plan, binding, phase and revision before use', async () => {
  const [plan, token] = [randomUUID(), randomUUID()], step = 'step_1', binding = randomBytes(32).toString('hex');
  const credential = randomBytes(32).toString('hex'), url = new URL('https://provider.example.test/events');
  url.username = 'synthetic'; url.password = credential;
  const payload = { messages: [{ role: 'tool', content: url.toString(), tool_call_id: 'original' }],
    executions: [], turns: 3, lastText: 'Saved observation' };
  rpc.mockResolvedValueOnce({ data: 4, error: null } as never);
  await expect(settleWorkflowTurn(plan, token, step, 3, binding, 'ready', payload)).resolves.toBe(4);
  const sent = rpc.mock.calls[0][1] as any;
  for (const privateValue of [credential, url.toString(), payload.lastText]) expect(JSON.stringify(sent)).not.toContain(privateValue);
  const row = { step_id: step, phase:'ready', version:4, binding, ciphertext:sent.p_ciphertext };
  rpc.mockResolvedValueOnce({ data: row, error:null } as never);
  expect((await readActiveWorkflowTurn(plan,token))?.payload).toEqual(payload);
  for (const [id,changed] of [[randomUUID(),row],[plan,{ ...row,phase:'reported' }], [plan,{ ...row,version:5 }],
    [plan,{...row,binding:randomBytes(32).toString('hex')}], [plan,{...row,step_id:'step_2'}]] as const) {
    rpc.mockResolvedValueOnce({ data:changed, error:null } as never);
    await expect(readActiveWorkflowTurn(id,token)).rejects.toThrow(/^Workflow checkpoint unavailable or invalid$/);
  }
});

it('fails before opening a turn without the encryption key and never trusts missing write acknowledgements', async () => {
  const binding = randomBytes(32).toString('hex'), plan=randomUUID(), token=randomUUID();
  delete process.env.ENCRYPTION_KEY;
  await expect(beginWorkflowTurn(plan,token,'s',0,binding)).rejects.toThrow();
  expect(rpc).not.toHaveBeenCalled();
  process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
  rpc.mockResolvedValueOnce({data:0,error:null} as never);
  await expect(beginWorkflowTurn(plan,token,'s',0,binding)).rejects.toThrow();
  const privateError = randomBytes(32).toString('hex');
  rpc.mockRejectedValueOnce(new Error(privateError));
  await expect(clearWorkflowTurn(plan,token,'s',3)).rejects.toThrow(/^Workflow checkpoint unavailable or invalid$/);
});