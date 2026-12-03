import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('pause is fenced, rolls back with the notice and releases real pending-work admission once', async () => {
  const db = new PGlite();
  const ids = Array.from({ length: 5 }, () => randomUUID());
  const [action, instance, site, user, revision] = ids;
  const expired = new Date(Date.now() - 16 * 60000).toISOString();
  const snap = { version: 1, revision, inFlight: true, inFlightKind: 'turn', lastActivityAt: expired,
    inFlightSince: expired, respawnCount: 0, execution: { callerSource: 'interactive', catalogUserSession: true } };
  const details = (s = snap) => JSON.stringify({ status: 'running', assistant_recovery: s });
  const pause = async (scope = ids) => (await db.query('select pause_stalled_assistant_turn($1,$2,$3,$4,$5) result', scope)).rows[0].result;
  const ready = async () => (await db.query('select status from load_ready_pending_work(10)')).rows;
  const set = async (s) => db.query('update instance_logs set details=$1 where id=$2', [details(s), action]);
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table instance_logs(id uuid primary key default gen_random_uuid(), instance_id uuid, site_id uuid, user_id uuid,
        log_type text, level text, message text, trusted_user_action boolean default false, details jsonb, parent_log_id uuid, created_at timestamptz default now());
      create table instance_plans(instance_id uuid, site_id uuid, status text, metadata jsonb);
      create table instance_pending_work(id uuid default gen_random_uuid(), instance_id uuid, status text, created_at timestamptz default now(), claimed_at timestamptz);`);
    for (const file of ['20260921183000_load_ready_pending_work.sql','20261203010000_pause_stalled_assistant_turn.sql']) {
      await db.exec(await readFile(new URL(`../../../../../../supabase/migrations/${file}`, import.meta.url), 'utf8'));
    }
    await db.query(`insert into instance_logs(id,instance_id,site_id,user_id,created_at,details,trusted_user_action,log_type)
      values($1,$2,$3,$4,$5,$6,true,'user_action')`, [action,instance,site,user,expired,details()]);
    await db.query("insert into instance_pending_work(instance_id,status) values ($1,'pending')", [instance]);
    for (const role of ['anon','authenticated','service_role']) {
      assert.equal((await db.query("select has_function_privilege($1,'pause_stalled_assistant_turn(uuid,uuid,uuid,uuid,uuid)','execute') ok", [role])).rows[0].ok, role === 'service_role');
    }
    for (let i=0;i<ids.length;i++) assert.equal(await pause(ids.map((id,j) => j===i ? randomUUID() : id)), 'skipped_changed_checkpoint');
    for (const patch of [{revision:randomUUID()}, {lastActivityAt:new Date().toISOString()}, {inFlight:false}, {lease_token:randomUUID()},
      {inFlightKind:'plan'}, {execution:{...snap.execution,instanceNodeId:randomUUID()}}, {execution:{}}]) {
      await set({...snap,...patch}); assert.equal(await pause(), 'skipped_changed_checkpoint');
    }
    await set(snap);
    await db.query("insert into instance_plans values ($1,$2,'active',$3)",[instance,site,{workflow_run:true}]);
    assert.equal(await pause(),'skipped_changed_checkpoint'); await db.exec('delete from instance_plans');
    await db.query("insert into instance_logs(instance_id,site_id,log_type,details,created_at) values ($1,$2,'thinking',$3,$4)",
      [instance,site,{last_activity_at:new Date().toISOString()},expired]);
    assert.equal(await pause(),'skipped_changed_checkpoint'); await db.exec("delete from instance_logs where log_type='thinking'");
    await db.query("insert into instance_logs(instance_id,site_id,log_type,trusted_user_action) values ($1,$2,'user_action',true)", [instance,site]);
    assert.equal(await pause(),'skipped_changed_checkpoint'); await db.query('delete from instance_logs where id<>$1',[action]);
    await db.exec("alter table instance_logs add constraint reject_notice check (log_type <> 'agent_action')");
    await assert.rejects(pause(), /reject_notice/); assert.deepEqual(await ready(), []);
    await db.exec('alter table instance_logs drop constraint reject_notice');
    assert.equal(await pause(), 'paused_session_required'); assert.equal(await pause(),'skipped_changed_checkpoint');
    const [row] = (await db.query('select details from instance_logs where id=$1',[action])).rows;
    assert.equal(row.details.status,'paused'); assert.deepEqual(row.details.assistant_recovery,snap);
    assert.deepEqual((await db.query('select parent_log_id from instance_logs where parent_log_id is not null')).rows,[{parent_log_id:action}]);
    assert.deepEqual(await ready(),[{status:'claimed'}]); assert.deepEqual(await ready(),[]);
    // Independent stale-turn fixtures must not inherit the previous notice's heartbeat.
    await db.exec('delete from instance_logs where parent_log_id is not null');
    await set({...snap,execution:{callerSource:'interactive',connectorIdHint:randomUUID()}}); assert.equal(await pause(),'paused_session_required');
    await db.exec('delete from instance_logs where parent_log_id is not null');
    await set({...snap,execution:{},respawnCount:5}); assert.equal(await pause(),'paused_recovery_limit');
  } finally { await db.close(); }
});