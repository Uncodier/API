import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('an interrupted pause is one atomic, fenced, actor-correlated timeline entry', async () => {
  const db = new PGlite();
  const [action, instance, site, user, revision, request] = Array.from({length: 6}, () => randomUUID());
  const scope = [action, instance, site, user, revision];
  const snap = { version: 1, revision, respawnCount: 2, messages: [{role:'user',content:'original request'}],
    toolObservations: [{ outcome:'unknown', name:'example operation' }], execution:{executionMode:'direct'} };
  const details = { status:'running', request_id:request, assistant_recovery:snap };
  const reason = 'execution_interrupted', message = 'This turn paused after an interruption.';
  const pause = async (params = [...scope, 2, reason, message]) =>
    (await db.query('select public.pause_interrupted_assistant_turn($1,$2,$3,$4,$5,$6,$7,$8) result', params)).rows[0].result;
  const set = async (d, trusted = true) => db.query('update instance_logs set details=$1,trusted_user_action=$2 where id=$3',[d,trusted,action]);
  const read = async () => (await db.query('select details from instance_logs where id=$1',[action])).rows[0].details;
  const notices = async () => (await db.query('select parent_log_id,message,level,details,instance_id,site_id,user_id from instance_logs where log_type=\'agent_action\'')).rows;
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table remote_instances(id uuid primary key, site_id uuid, is_archived boolean);
      create table instance_logs(id uuid primary key default gen_random_uuid(), instance_id uuid, site_id uuid, user_id uuid,
        log_type text, level text, message text, trusted_user_action boolean default false, details jsonb, parent_log_id uuid, created_at timestamptz default now());`);
    await db.exec(await readFile(new URL('../../../../../../../supabase/migrations/20261210020000_pause_interrupted_assistant_turn.sql', import.meta.url), 'utf8'));
    await db.query('insert into remote_instances values($1,$2,false)',[instance,site]);
    await db.query(`insert into instance_logs(id,instance_id,site_id,user_id,created_at,details,trusted_user_action,log_type)
      values($1,$2,$3,$4,now()-interval '1 minute',$5,true,'user_action')`,[action,instance,site,user,details]);
    for (const role of ['anon','authenticated','service_role']) {
      assert.equal((await db.query("select has_function_privilege($1,'public.pause_interrupted_assistant_turn(uuid,uuid,uuid,uuid,uuid,integer,text,text)','execute') ok",[role])).rows[0].ok, role === 'service_role');
    }
    for (let i = 0; i < scope.length; i++) assert.equal(await pause([...scope.map((id,j) => i===j ? randomUUID() : id), 2, reason,message]),'superseded');
    assert.equal(await pause([...scope,1,reason,message]),'superseded');
    assert.equal(await pause([...scope,2,'raw payload',message]),'unconfirmed');
    await set(details,false); assert.equal(await pause(),'superseded');
    await set({...details,assistant_recovery:{...snap,lease_token:randomUUID()}}); assert.equal(await pause(),'superseded');
    for (const status of ['completed','cancelled','stopped','failed','paused']) {
      await set({...details,status}); assert.equal(await pause(),'superseded');
    }
    await set(details); await db.exec('update remote_instances set is_archived=true');
    assert.equal(await pause(),'superseded'); await db.exec('update remote_instances set is_archived=false');

    // Either both writes commit or neither does; no fallback instance/error mutation.
    await db.exec("alter table instance_logs add constraint deny_notice check(log_type<>'agent_action')");
    await assert.rejects(pause(), /deny_notice/); assert.deepEqual(await read(),details);
    await db.exec('alter table instance_logs drop constraint deny_notice');
    assert.equal(await pause(),'paused'); assert.equal(await pause(),'paused');
    assert.equal(await pause([...scope,2,'recovery_exhausted',message]),'superseded');
    assert.deepEqual(await read(),{...details,status:'paused', recovery_pause_code:'ASSISTANT_INTERRUPTED_PAUSED',recovery_pause_reason:reason});
    assert.deepEqual(await notices(), [{parent_log_id:action,message,level:'info',site_id:site,instance_id:instance,user_id:user,
      details:{code:'ASSISTANT_INTERRUPTED_PAUSED',source:'assistant_recovery_pause',recovery_pause_reason:reason,
        response_type:'assistant_response',user_log_id:action,request_id:request}}]);

    // Only fully independent Gear turns may coexist. Never pause the new actor.
    await db.query(`insert into instance_logs(instance_id,site_id,user_id,log_type,trusted_user_action,details)
      values($1,$2,$3,'user_action',true,'{"status":"running"}')`,[instance,site,randomUUID()]);
    for (const [flag, agentType, executionMode] of [[true,'gear','plan'],[true,'other','direct'],[false,'gear','direct'],[true,'gear','direct']]) {
      await set({...details,gear_independent_turn:flag,assistant_recovery:{...snap,execution:{agentType,executionMode}}});
      assert.equal(await pause(),flag && agentType==='gear' && executionMode==='direct' ? 'paused' : 'superseded');
    }
    assert.deepEqual((await db.query("select details from instance_logs where id<>$1 and log_type='user_action'",[action])).rows,[{details:{status:'running'}}]);
  } finally { await db.close(); }
});