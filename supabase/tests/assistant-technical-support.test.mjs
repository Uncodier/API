import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('stores the original report and one notification claim only for the exact trusted channel action', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE service_role; CREATE ROLE anon; CREATE ROLE authenticated;
      CREATE SCHEMA connector_result_private;
      CREATE TABLE connector_result_private.record_turn_heads(instance_id uuid PRIMARY KEY, action_id uuid);
      CREATE TABLE connector_result_private.direct_ask_submissions(action_id uuid PRIMARY KEY);
      CREATE TABLE public.remote_instances(id uuid PRIMARY KEY, site_id uuid, owner_id uuid, is_archived boolean);
      CREATE TABLE public.instance_logs(id uuid PRIMARY KEY, site_id uuid, instance_id uuid, user_id uuid,
        trusted_user_action boolean, log_type text, details jsonb, created_at timestamptz DEFAULT now(), agent_id uuid);
      CREATE TABLE public.gear_ingress_receipts(action_id uuid PRIMARY KEY, site_id uuid, instance_id uuid, admitted boolean, phase text);
      CREATE FUNCTION public.procurement_workflow_instance_can_read(uuid,uuid,uuid) RETURNS boolean LANGUAGE sql
        AS $$ SELECT EXISTS (SELECT 1 FROM public.remote_instances WHERE (site_id,id,owner_id)=($1,$2,$3)) $$;
    `);
    await db.exec(await readFile(new URL('../migrations/20261213010000_assistant_technical_support.sql', import.meta.url), 'utf8'));
    const site = randomUUID(), instance = randomUUID(), actor = randomUUID(), agent = randomUUID();
    await db.query('INSERT INTO remote_instances VALUES ($1,$2,$3,false)', [instance, site, actor]);
    const report = { summary: 'Export', description: 'Timeout' };
    async function admit(channel) {
      const action = randomUUID();
      const details = { status: 'running', prompt_source: 'assistant_route', assistant_recovery: { version: 1,
        respawnCount: 0, inFlight: true, inFlightKind: 'turn', execution: { executionMode: 'direct', ...(channel === 'market_fit'
          ? { callerSource: 'interactive', catalogUserSession: true } : { agentType: 'gear' }) } },
        ...(channel === 'market_fit' ? { ask_request_sha256: '0'.repeat(64) }
          : { gear_independent_turn: true, [channel === 'gear_email' ? 'message_id' : 'message_sid']: 'internal-provider-reference' }),
      };
      await db.query(`INSERT INTO instance_logs(id,site_id,instance_id,user_id,trusted_user_action,log_type,details,agent_id)
        VALUES ($1,$2,$3,$4,true,'user_action',$5,$6)`, [action, site, instance, actor, details, agent]);
      return action;
    }
    async function call(action, host, { generation = 0, user = actor, body = report, notify = true } = {}) {
      const result = await db.query('SELECT record_assistant_technical_support($1,$2,$3,$4,$5,$6,$7,$8) AS receipt',
        [site, instance, user, action, generation, host, body, notify]);
      return result.rows[0].receipt;
    }
    const web = await admit('market_fit');
    assert.equal(await call(web, 'market_fit'), null);
    await db.query('INSERT INTO connector_result_private.direct_ask_submissions VALUES ($1)', [web]);
    await db.query('INSERT INTO connector_result_private.record_turn_heads VALUES ($1,$2)', [instance, randomUUID()]);
    assert.equal(await call(web, 'market_fit'), null);
    await db.query('UPDATE connector_result_private.record_turn_heads SET action_id=$1', [web]);
    assert.equal(await call(web, 'market_fit', { user: randomUUID() }), null);
    assert.equal(await call(web, 'market_fit', { generation: 1 }), null);
    const stored = await call(web, 'market_fit', { notify: false });
    assert.equal(stored.notification_state, 'unconfigured');
    assert.equal(stored.send_claim, false);
    await db.exec('SET ROLE service_role');
    const claimed = await call(web, 'market_fit', { body: { summary: 'Replacement' } });
    assert.equal(claimed.send_claim, true);
    assert.equal(claimed.id, stored.id);
    assert.deepEqual(claimed.ticket.report, report);
    assert.equal(claimed.ticket.agent_id, agent);
    assert.equal(claimed.ticket.channel, 'market_fit');
    assert.equal((await call(web, 'market_fit')).send_claim, false);
    await db.exec('RESET ROLE');
    for (const channel of ['gear_whatsapp', 'gear_email']) {
      const action = await admit(channel);
      assert.equal(await call(action, 'gear'), null);
      await db.query(`INSERT INTO gear_ingress_receipts VALUES ($1,$2,$3,true,'dispatching')`, [action, site, instance]);
      assert.equal(await call(action, 'market_fit'), null);
      const receipt = await call(action, 'gear');
      assert.equal(receipt.ticket.channel, channel);
      assert.equal(receipt.ticket.action_id, action);
      assert.doesNotMatch(JSON.stringify(receipt), /internal-provider-reference/);
      await db.query(`UPDATE instance_logs SET details = details || '{"status":"cancelled"}' WHERE id=$1`, [action]);
      assert.equal(await call(action, 'gear'), null);
    }
    await db.exec('SET ROLE authenticated');
    await assert.rejects(call(web, 'market_fit'), /permission denied/);
    await assert.rejects(db.exec('SELECT * FROM assistant_technical_support_requests'), /permission denied/);
  } finally {
    await db.close();
  }
});