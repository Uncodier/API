// Run explicitly with Node 22.18+ from API, with the sibling schema checkout.
// Local SQL compatibility test, NOT an installer or a full Supabase replica.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshPostgres } from '../../src/lib/procurement/__tests__/fixtures/workflow-postgres.ts';

const root = fileURLToPath(new URL('../../',import.meta.url));
const canonical = join(root,'../makinari-db-scheme');
const baseline = join(canonical,'bootstrap/supabase/migrations');
const read = path => readFileSync(path,'utf8');
const mirror = path => {
  const source=read(join(canonical,'supabase',path));
  assert.ok(source===read(join(root,'supabase',path)),`Canonical mismatch: ${path}`);
  return source;
};
const candidates = [
  '20261223210000_requirement_operation_budget.sql',
  '20261223213000_requirement_checkpoint_handoff.sql',
  '20261224001000_assistant_history_segments.sql',
  '20261224002000_pending_work_signals.sql',
  '20261224003000_assistant_search_receipts.sql',
].map(name=>mirror(`migrations/${name}`));
const preflight=mirror('tests/autonomy_preflight.sql');
const source=readdirSync(baseline).filter(file=>/_qa_baseline_\d+\.sql$/.test(file)).sort()
  .map(file=>read(join(baseline,file))).join('\n');
// Use complete, unmodified definitions from the canonical pg_dump. Fail on
// ambiguous matches or format drift. Do not execute unrelated bootstrap SQL.
function definition(kind,name) {
  const end=kind==='FUNCTION'?'\\$\\$;':'\\);';
  const matches=source.match(new RegExp(`^CREATE ${kind} public\\.${name}\\b[^]*?^${end}$`,'gm'));
  assert.equal(matches?.length,1,`${kind} ${name}`);
  return matches[0];
}
const tables=['sites','remote_instances','instance_logs','instance_pending_work','instance_plans','requirements',
  'requirement_commands','requirement_status','harness_sessions','harness_requirement_runs','billing',
  'credit_transactions','harness_model_credit_reservations','image_generation_credit_reservations',
  'openrouter_generation_charges','sandbox_billing_resources','sandbox_billing_sessions'];
const functions=['agent_requirement_runner_allowed','assert_agent_requirement_run','finish_agent_requirement_cycle',
  'requirement_budget_observation','reserve_agent_requirement_credits','renew_site_plan_credits',
  'claim_harness_session','save_harness_session','release_harness_session','control_harness_session','load_ready_pending_work'];
const db=freshPostgres();
try {
  const sql=db.query;
  sql(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;
    CREATE SCHEMA extensions; CREATE EXTENSION "uuid-ossp" SCHEMA extensions;
    ${definition('TYPE','requirement_type')}
    ${definition('FUNCTION','valid_harness_snapshot')}
    ${tables.map(name=>definition('TABLE',name)).join('\n')}
    ALTER TABLE instance_logs ADD PRIMARY KEY(id);
    ALTER TABLE instance_pending_work ADD PRIMARY KEY(id);
    ${functions.map(name=>definition('FUNCTION',name)).join('\n')}`);
  for(const file of ['20261118230000_withdrawable_credit_consumption.sql',
    '20261118230001_withdrawable_credit_reservations.sql','20261119223000_connector_identity_guards.sql']) {
    sql(mirror(`migrations/${file}`));
  }
  const [site,user,instance,req,session,item,action,turn,revision,next]=Array.from({length:10},()=>randomUUID());
  const cron=`agent-cron-${randomUUID()}`;
  sql(`INSERT INTO sites(id,name,user_id) VALUES('${site}','Offline','${user}');
    INSERT INTO remote_instances(id,name,site_id,user_id,created_by,instance_type,status)
      VALUES('${instance}','Offline','${site}','${user}','${user}','browser','running');
    INSERT INTO billing(site_id,credits_available,purchased_credits_available,plan_credit_anchor,plan_credit_period_start,plan_credit_period_end)
      VALUES('${site}',10,10,now(),now(),now()+interval '1 day');
    INSERT INTO requirements(id,title,priority,status,completion_status,site_id,user_id,budget,metadata,
        cron_lock_run_id,cron_lock_active,cron_lock_expires_at)
      VALUES('${req}','Offline','medium','in-progress','pending','${site}','${user}',1,
        '{"requirement_execution_generation":1,"runner_instance_id":"${instance}"}',
        '${cron}',true,now()+interval '5 minutes');
    INSERT INTO harness_requirement_runs(requirement_id,site_id,session_id,generation)
      VALUES('${req}','${site}','${session}',1);
    INSERT INTO instance_pending_work(id,site_id,user_id,instance_id,message)
      VALUES('${item}','${site}','${user}','${instance}','Offline');`);
  sql(preflight);
  const state=()=>sql('SELECT jsonb_agg(to_jsonb(r)) FROM requirements r');
  const original=state();
  for(const file of candidates) sql(file);
  assert.equal(state(),original);
  const transfer=(mode,id,version='NULL')=>JSON.parse(sql(`SELECT transfer_requirement_checkpoint(
    '${req}','${id}',1,'${session}','${site}','${user}','${instance}','${mode}',${version},2)`));
  const snapshot={id:session,version:0,status:'queued',request:{objective:'Local compatibility',requirementId:req,
    repository:{url:'https://example.test/offline'},limits:{maxTurns:10,maxOutputTokens:1024,maxTotalTokens:10000,maxActiveMs:30000}},
    messages:[],turns:0,allocatedTokens:0,activeMs:0,uncertainOperations:[],createdAt:new Date(0),updatedAt:new Date(0)};
  if (process.argv.includes('--workflow')) {
    const {rehearseWorkflow}=await import('./autonomy-workflow.mjs');
    const second=randomUUID(), secondSession=randomUUID(), runId=`agent-cron-${randomUUID()}`;
    sql(`INSERT INTO requirements(id,title,priority,status,completion_status,site_id,user_id,budget,metadata,
        cron_lock_run_id,cron_lock_active,cron_lock_expires_at)
      VALUES('${second}','Workflow','medium','in-progress','pending','${site}','${user}',1,
        '{"requirement_execution_generation":1,"runner_instance_id":"${instance}"}',
        '${runId}',true,now()+interval '5 minutes');
      INSERT INTO harness_requirement_runs(requirement_id,site_id,session_id,generation)
        VALUES('${second}','${site}','${secondSession}',1);`);
    await rehearseWorkflow(sql,{requirementId:second,instanceId:instance,siteId:site,userId:user,sessionId:secondSession,
      executionGeneration:1,runId},{...snapshot,id:secondSession,request:{...snapshot.request,requirementId:second,
        limits:{...snapshot.request.limits,maxTurns:100}}});
  }
  const worker=transfer('start',cron);
  assert.equal(worker.state,'acquired');
  sql(`INSERT INTO harness_sessions(id,site_id,user_id,snapshot) VALUES('${session}','${site}','${user}','${JSON.stringify(snapshot)}');
    SELECT claim_harness_session('${session}','${site}','offline',300);`);
  const key=randomBytes(32).toString('hex');
  const debit=`SELECT admit_assistant_search_charge('${site}','${key}',0.1,'web_search','offline',
    '{"query_sha256":"${randomBytes(32).toString('hex')}"}','${req}','${session}','${worker.run_id}',1)`;
  assert.equal(JSON.parse(sql(debit)).admitted,true);
  assert.equal(JSON.parse(sql(debit)).state,'already_debited');
  assert.equal(sql(`SELECT release_harness_session('${session}','${site}','offline')`),'t');
  const offer=transfer('offer',worker.run_id,1);
  assert.equal(offer.state,'offered');
  const consumer=transfer('consume',offer.run_id,1);
  assert.equal(consumer.state,'acquired');
  assert.equal(transfer('consume',offer.run_id,1).state,'denied');
  // R10: a stale writer using the pre-upgrade finish RPC cannot release the
  // newer claim. A user pause during drain wins over a late success report.
  const finish=id=>sql(`SELECT finish_agent_requirement_cycle('${req}','${id}',1,'${session}',
    'completed','','Delayed projection')`);
  const beforeDrain=state();
  assert.equal(finish(cron),'f');
  assert.equal(finish(worker.run_id),'f');
  assert.equal(state(),beforeDrain);
  assert.equal(sql(`SELECT count(*) FROM requirement_status WHERE requirement_id='${req}'`),'0');
  const paused=sql(`SELECT control_harness_session('${session}','${site}','pause')`);
  assert.equal(JSON.parse(paused).status,'paused');
  assert.equal(transfer('offer',consumer.run_id,2).state,'denied');
  assert.equal(finish(consumer.run_id),'t');
  assert.equal(finish(consumer.run_id),'f');
  assert.equal(sql(`SELECT status FROM requirements WHERE id='${req}' AND NOT cron_lock_active`),'blocked');
  assert.equal(sql(`SELECT stage FROM requirement_status WHERE requirement_id='${req}'`),'blocked');
  assert.equal(sql(`SELECT snapshot FROM harness_sessions WHERE id='${session}'`),paused);
  assert.equal(JSON.parse(sql(debit)).state,'already_debited');
  assert.equal(sql('SELECT count(*) FROM credit_transactions'),'1');
  assert.equal(sql(`SELECT id FROM claim_ready_pending_work('${site}','${instance}',1)`),item);
  assert.equal(sql('SELECT count(*) FROM load_ready_pending_work(200)'),'0');
  const initial={version:1,respawnCount:0,execution:{},inFlight:true,inFlightKind:'turn',turnId:turn,revision};
  const digest=randomBytes(32).toString('hex');
  const updated={version:1,respawnCount:0,execution:{},inFlight:false,revision:next,messages:[],history:{through:1,digest}};
  const details=assistant_recovery=>JSON.stringify({status:'running',assistant_recovery});
  sql(`INSERT INTO instance_logs(id,site_id,user_id,instance_id,log_type,trusted_user_action,message,details)
    VALUES('${action}','${site}','${user}','${instance}','user_action',true,'Offline','${details(initial)}')`);
  const scope=`'${action}','${instance}','${site}','${user}'`;
  const archive=`SELECT commit_assistant_history_segment(${scope},'${revision}',0,'${turn}','${details(updated)}',
    '[{"role":"assistant","content":"Closed"}]')`;
  assert.equal(sql(archive),'t');
  assert.equal(sql(archive),'f');
  assert.equal(JSON.parse(sql(`SELECT read_assistant_history_segment(${scope},'${next}','${digest}')`)).rows.length,1);
  console.log('PASS: canonical dependency subset, five identical migrations, active claim, exclusive handoff, stale writers, pause during drain, search debit, FIFO, history');
} finally { db.stop(); }