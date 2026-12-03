import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chargeOpenRouterUsage } from '../openrouter-usage-billing';

const rpc = jest.fn();
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: (...args: unknown[]) => rpc(...args) } }));

it('settles the global-key charge once after funding a site that initially has only one cent', async () => {
  rpc.mockResolvedValue({ data: { success: false }, error: null });
  const input = { siteId: randomUUID(), eventId: randomUUID(), generationId: `gen-${randomUUID()}`,
    usage: { cost: 0, is_byok: true, cost_details: { upstream_inference_cost: 0.0158375 } } };
  await expect(chargeOpenRouterUsage(input)).rejects.toThrow('reconciliation');
  const [name, args] = rpc.mock.calls[0];
  expect(name).toBe('bill_openrouter_generation');
  // Run exactly the adapter's RPC arguments through the real migrations in memory.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { PGlite } from '@electric-sql/pglite';
    import assert from 'node:assert/strict';
    import { walletReservationSchema } from './src/lib/services/billing/__tests__/wallet-reservation-bootstrap.mjs';
    import { readFileSync } from 'node:fs';
    const args = JSON.parse(readFileSync(0, 'utf8'));
    const db = new PGlite();
    try {
      await db.exec(walletReservationSchema);
      await db.exec("SET request.jwt.claim.role='service_role'");
      const site = args.p_site_id;
      await db.query("INSERT INTO sites(id,name) VALUES($1,'Synthetic BYOK')", [site]);
      await db.query('SELECT initialize_site_billing($1)', [site]);
      const fund = n => db.query('UPDATE billing SET plan_credits_available=0,legacy_credits_available=0,purchased_credits_available=$2,account_balance=0 WHERE site_id=$1',[site,n]);
      const bill = async () => (await db.query('SELECT bill_openrouter_generation($1,$2,$3,$4) AS result',
        [site,args.p_event_id,args.p_provider_cost,args.p_metadata])).rows[0].result;
      await fund('0.01');
      assert.equal((await bill()).error, 'Insufficient credits');
      assert.equal((await db.query('SELECT state FROM openrouter_generation_charges WHERE event_id=$1',[args.p_event_id])).rows[0].state,'pending');
      await fund('0.05');
      const paid = await bill();
      assert.equal(paid.charged, 0.019796875);
      assert.deepEqual(await bill(), paid);
      assert.equal((await db.query('SELECT credits_available = 0.030203125 AS exact FROM billing WHERE site_id=$1',[site])).rows[0].exact,true);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM credit_transactions WHERE site_id=$1',[site])).rows[0].n,1);
    } finally { await db.close(); }
  `], { encoding: 'utf8', input: JSON.stringify(args), timeout: 30000 });
  if (result.status !== 0) throw new Error(result.stderr || result.error?.message || 'PostgreSQL test failed');
}, 35000);
