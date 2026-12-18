import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

test('materialized workflow turn journal fences interruptions, stale claims, revisions and private history', async () => {
  const db = new PGlite();
  const source = file => readFileSync(new URL('../migrations/'+file, import.meta.url),'utf8');
  const scalar = async (sql, args=[]) => (await db.query(sql,args)).rows[0].v;
  const [plan,run,instance,site,actor,token,nextToken] = Array.from({length:7},()=>randomUUID());
  const binding=randomBytes(32).toString('hex'), opaque='v1.'+randomBytes(64).toString('base64');
  const call = (owner,op,step=null,version=null,hash=null,blob=null,reason=null) =>
    scalar('select workflow_turn_checkpoint($1,$2,$3,$4,$5,$6,$7,$8) v',[plan,owner,op,step,version,hash,blob,reason]);
  const patch = (owner,revision,changes) => scalar('select patch_claimed_workflow_plan($1,$2,$3,$4)::text v',[plan,owner,revision,JSON.stringify(changes)]);
  try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE TABLE instance_plans(id uuid PRIMARY KEY,instance_id uuid,user_id uuid,site_id uuid,parent_plan_id uuid,
        metadata jsonb,status text,steps jsonb,updated_at timestamptz,started_at timestamptz,completed_at timestamptz,
        steps_completed integer,progress_percentage integer);
      CREATE TABLE workflow_runs(id uuid PRIMARY KEY,run_plan_id uuid REFERENCES instance_plans,instance_id uuid,user_id uuid,
        site_id uuid,template_plan_id uuid,status text,updated_at timestamptz);`);
    await db.exec(source('20260918233600_workflow_run_claim_leases.sql'));
    await db.exec(source('20261218010300_workflow_turn_checkpoints.sql'));
    await db.query(`insert into instance_plans(id,instance_id,user_id,site_id,metadata,status,steps,updated_at) values
      ($1,$2,$3,$4,'{"workflow_run":true}','pending','[{"id":"a","status":"pending"},{"id":"b","status":"pending"}]',now())`,[plan,instance,actor,site]);
    await db.query(`insert into workflow_runs(id,run_plan_id,instance_id,user_id,site_id,status) values($1,$2,$3,$4,$5,'pending')`,[run,plan,instance,actor,site]);
    const old = await scalar('select updated_at::text v from instance_plans');
    await db.exec('set role authenticated');
    await assert.rejects(()=>call(token,'read'),/permission denied/);
    await assert.rejects(()=>scalar('select prepare_explicit_workflow_resume($1) v',[plan]),/permission denied/);
    await assert.rejects(()=>db.query('select * from workflow_turn_private.checkpoints'),/permission denied/);
    await db.exec('reset role; set role service_role');
    await assert.rejects(()=>db.query('select * from workflow_turn_private.checkpoints'),/permission denied/);
    const claim=owner=>scalar('select claim_workflow_run_execution($1,$2,60) v',[plan,owner]);
    assert.equal((await claim(token)).state,'claimed');
    assert.equal(await call(token,'read'),null);
    await db.exec('reset role');
    await db.query('update instance_plans set site_id=$1',[randomUUID()]);
    await db.exec('set role service_role');
    await assert.rejects(()=>call(token,'read'),/owner mismatch/);
    await db.exec('reset role');
    await db.query('update instance_plans set site_id=$1',[site]);
    await db.exec('set role service_role');
    let rev=await patch(token,old,{status:'in_progress'});
    await assert.rejects(()=>patch(token,old,{status:'failed'}),/revision changed/);
    assert.equal(await call(token,'begin','a',0,binding),1);
    await assert.rejects(()=>call(token,'begin','a',1,binding),/not resumable/);
    await assert.rejects(()=>call(token,'begin','b',0,binding),/conflict/);
    await db.exec('reset role');
    await db.query("update workflow_runs set claim_expires_at=now()-interval '1 second'");
    await db.exec('set role service_role');
    await assert.rejects(()=>call(token,'read'));
    assert.equal((await claim(nextToken)).state,'claimed');
    assert.equal((await call(nextToken,'read')).phase,'running');
    await assert.rejects(()=>call(nextToken,'ready','a',1,binding,opaque),/not resumable/);
    await assert.rejects(()=>call(nextToken,'clear','a',1));
    await assert.rejects(()=>call(token,'reported','a',1,binding,opaque));
    await assert.rejects(()=>patch(token,rev,{status:'failed'}));

    // Independent clean fixture for acknowledged hand-off; never unlock a real interrupted turn.
    await db.exec('reset role; truncate workflow_turn_private.checkpoints; set role service_role');
    assert.equal(await call(nextToken,'begin','a',0,binding),1);
    assert.equal(await call(nextToken,'ready','a',1,binding,opaque,'credit_exhausted'),2);
    assert.equal((await call(nextToken,'read','a')).ciphertext,opaque);
    await assert.rejects(()=>call(nextToken,'begin','a',1,binding),/conflict/);
    await assert.rejects(()=>call(nextToken,'begin','a',2,randomBytes(32).toString('hex')),/changed/);
    // Lost acknowledgement after recording the stop but before projecting it publicly.
    await assert.rejects(()=>call(nextToken,'begin','a',2,binding),/not resumable/);
    rev = await patch(nextToken,rev,{status:'paused',stop_reason:'credit_exhausted'});
    const resume = () => scalar('select prepare_explicit_workflow_resume($1) v',[plan]);
    assert.equal(await resume(),false); // Original claim not yet released.
    await assert.rejects(()=>call(nextToken,'begin','a',2,binding));
    // Public pause committed; simulate process loss before normal lease release.
    await db.exec("reset role; update workflow_runs set claim_expires_at=now()-interval '1 second'; set role service_role");
    assert.equal(await resume(),true);
    assert.equal(await scalar('select renew_workflow_run_execution_claim($1,$2,60) v',[plan,nextToken]),false);
    await db.exec('reset role');
    rev = await scalar('select updated_at::text v from instance_plans');
    await db.exec('set role service_role');
    assert.equal((await claim(token)).state,'claimed');
    assert.equal((await call(token,'read')).resume_authorized,true);
    assert.equal(await call(token,'begin','a',2,binding),3);
    assert.equal(await call(token,'reported','a',3,binding,opaque),4);
    await assert.rejects(()=>call(token,'begin','a',4,binding),/not resumable/);
    await patch(token,rev,{status:'completed',steps_completed:2});
    assert.equal(await call(token,'clear','a',4),true);
    await assert.rejects(()=>call(token,'begin','b',0,binding),/changed/);
    assert.equal(await call(token,'read'),null);
    await db.exec('reset role');
    await db.query("update instance_plans set status='paused', metadata=metadata||'{\"workflow_stop_reason\":\"credit_exhausted\"}'::jsonb");
    await db.exec('set role service_role');
    assert.equal(await resume(),false); // Editable plan data alone is not authority to undo a pause.
  } finally { await db.close(); }
});