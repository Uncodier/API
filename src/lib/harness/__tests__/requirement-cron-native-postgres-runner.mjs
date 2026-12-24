// Real disposable PostgreSQL, socket only. Never reads .env or database URLs.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const bin = '/opt/homebrew/opt/postgresql@17/bin';
const directory = mkdtempSync('/tmp/requirement-cron-pg-');
const env = { PATH: process.env.PATH, LC_ALL: 'C', LANG: 'C' };
const args = ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', directory, '-p', '55448', '-U', 'postgres', '-d', 'postgres'];
const run = (name, argv, options = {}) => execFileSync(join(bin, name), argv,
  { encoding: 'utf8', env, timeout: 60_000, stdio: 'pipe', ...options });
const sql = input => run('psql', args, { input }).trim();
const load = name => sql(readFileSync(join(root, 'supabase/migrations', name), 'utf8'));
const id = n => `b0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const site = id(1), user = id(2), requirement = id(3), badSite = id(4);
const claimSql = "SELECT public.claim_agent_requirement_run('{}',10,300,'{}');";
const claim = () => JSON.parse(sql(claimSql) || 'null');
const seed = () => sql(`INSERT INTO requirements(id,site_id,user_id,status,created_at,updated_at,metadata)
  VALUES('${requirement}','${site}','${user}','backlog','2026-08-01','2026-11-03','{}');`);
const reset = () => sql(`DELETE FROM requirement_migration_lifecycle; DELETE FROM requirement_status;
  DELETE FROM harness_requirement_runs; DELETE FROM harness_sessions; DELETE FROM requirements;
  DELETE FROM instance_plans; DELETE FROM instance_logs; DELETE FROM remote_instances;
  UPDATE sites SET archived_at=NULL; UPDATE billing SET credits_available=20;`);
const evidence = () => sql(`SELECT jsonb_build_object('requirements',(SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM requirements r),
  'instances',(SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM remote_instances i),
  'mappings',(SELECT jsonb_agg(to_jsonb(h) ORDER BY requirement_id) FROM harness_requirement_runs h),
  'sessions',(SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM harness_sessions s),
  'statuses',(SELECT jsonb_agg(to_jsonb(st) ORDER BY id) FROM requirement_status st));`);
const waitFor = async predicate => {
  for (let i=0; i<200; i++) { if(predicate()) return; await new Promise(r=>setTimeout(r,25)); }
  throw new Error('Timed out waiting for disposable PostgreSQL lock');
};
const connection = input => {
  const child=spawn(join(bin,'psql'),args,{env,stdio:['pipe','pipe','pipe']});
  let stdout='',stderr=''; child.stdout.on('data',v=>stdout+=v); child.stderr.on('data',v=>stderr+=v);
  const result=new Promise((resolve,reject)=>child.on('exit',code=>code===0?resolve(stdout.trim()):reject(new Error(stderr))));
  child.stdin.write(input); return {child,result};
};
try {
  run('initdb',['-D',join(directory,'data'),'-U','postgres','-A','trust','--no-locale','--encoding=UTF8']);
  run('pg_ctl',['-D',join(directory,'data'),'-l',join(directory,'server.log'),'-o',
    `-F -p 55448 -k ${directory} -c listen_addresses='' -c lc_messages=C`, '-w','start']);
  // Reuse the existing harness's minimal schema verbatim, not a scheduler mock.
  const harness=readFileSync(join(root,'src/lib/harness/__tests__/requirement-cron-sql.test.ts'),'utf8');
  const setup=harness.slice(harness.indexOf("      await db.exec('CREATE ROLE"),harness.indexOf('      // Install real historical'));
  await runInNewContext('(async()=>{'+setup+'})()', {db:{exec:async text=>sql(text)}});
  for(const name of ['20260923225900_review_quarantine_receipts.sql','20260923230000_durable_review_quarantine.sql',
    '20260923230100_stamp_review_quarantine.sql','20260930010000_requirement_migration_lifecycle.sql',
    '20261003010000_migration_execution_handoff.sql','20261014010000_portable_harness_sessions.sql',
    '20261014020000_portable_harness_host_state.sql','20261014030000_agent_driven_requirement_cron.sql',
    '20261020200000_requirement_cross_instance_commands.sql','20261023200000_agent_requirement_nonblocking_wait.sql',
    '20261103210000_requirement_created_or_updated_scope.sql']) load(name);
  sql(`ALTER TABLE sites ADD COLUMN archived_at timestamptz;
    CREATE TABLE billing(site_id uuid PRIMARY KEY,credits_available numeric);
    INSERT INTO sites(id) VALUES('${site}'),('${badSite}'); INSERT INTO auth.users VALUES('${user}');
    INSERT INTO billing VALUES('${site}',20),('${badSite}',20);`);
  seed();const before=evidence();
  const functions = () => JSON.parse(sql(`SELECT json_agg(json_build_object('oid',oid,'name',proname,'owner',proowner,
    'acl',proacl,'definer',prosecdef,'config',proconfig,'definition',pg_get_functiondef(oid)) ORDER BY proname)
    FROM pg_proc WHERE proname IN ('claim_agent_requirement_run','claim_agent_requirement_run_before_commands');`));
  const old=functions();
  const migration='20261104110000_requirement_site_credit_admission.sql';
  load(migration);load(migration);
  const current=functions();assert.deepEqual(current[0],old[0],'public command wrapper unchanged');
  assert.deepEqual({...current[1],definition:null},{...old[1],definition:null});
  assert.equal(evidence(),before,'migration/reapply performs no data writes');
  // Use the installed candidate SELECT, including its locks and joins, rather
  // than a lookalike query that could use an index the scheduler cannot.
  reset();
  sql(`INSERT INTO requirements(id,site_id,user_id,status,created_at,updated_at,metadata)
    SELECT gen_random_uuid(),'${site}','${user}',CASE WHEN n%3=0 THEN 'blocked' ELSE 'done' END,
      now(),now(),CASE WHEN n%3=0 THEN '{"execution_hold":true}'::jsonb ELSE '{}'::jsonb END
    FROM generate_series(1,20000) n;
    CREATE INDEX idx_requirements_status ON requirements(status);
    CREATE INDEX idx_requirements_site_id ON requirements(site_id);
    ANALYZE requirements; ANALYZE billing; ANALYZE sites;`);
  const candidate = current[1].definition.split('FOR r IN ')[1].split('\n  LOOP')[0]
    .replaceAll('p_excluded_ids', '$1').replaceAll('p_scheduled_ids', '$2').replace(/([><]=?)t\b/g, (_, op) => op + '$3');
  const plan = () => JSON.parse(sql(`SET plan_cache_mode=force_generic_plan;
    PREPARE candidates(uuid[],uuid[],timestamptz) AS ${candidate};
    EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE candidates('{}','{}',now())`))[0].Plan;
  const baseline = plan();
  const claimIndex = '20261128033000_requirement_claim_candidates.sql';
  load(claimIndex);
  const indexed = plan();
  assert.match(JSON.stringify(indexed), /requirements_claim_candidates_idx/);
  assert.equal(indexed['Actual Rows'], 0);
  assert.ok(indexed['Shared Hit Blocks'] < baseline['Shared Hit Blocks']);
  assert.deepEqual(functions(),current,'index leaves claim definitions, identity and grants unchanged');
  console.log(`Idle candidate shared hits: ${baseline['Shared Hit Blocks']} -> ${indexed['Shared Hit Blocks']}`);
  // Two claim transactions, one slot: the waiter sees the committed lease,
  // not an idle snapshot. The tie on updated_at is resolved by requirement ID.
  reset();seed();
  sql(`INSERT INTO requirements(id,site_id,user_id,status,created_at,updated_at,metadata)
    SELECT '${id(10)}',site_id,user_id,status,created_at,updated_at,metadata FROM requirements;`);
  const oneSlot = "SELECT public.claim_agent_requirement_run('{}',1,300,'{}');";
  const first = connection(`SET application_name='claim-slot-first'; BEGIN; ${oneSlot}\n`);
  await waitFor(()=>sql("SELECT count(*) FROM pg_stat_activity WHERE application_name='claim-slot-first' AND state='idle in transaction'")==='1');
  const waiter = connection(`SET application_name='claim-slot-waiter'; SET statement_timeout='10s'; ${oneSlot}\n`);
  waiter.child.stdin.end();
  await waitFor(()=>sql("SELECT count(*) FROM pg_stat_activity WHERE application_name='claim-slot-waiter' AND wait_event_type='Lock'")==='1');
  first.child.stdin.end('COMMIT;\n');
  assert.equal(JSON.parse(await first.result).run.requirementId, requirement);
  assert.deepEqual(JSON.parse(await waiter.result), {state:'capacity_full'});
  assert.equal(sql('SELECT count(*) FROM requirements WHERE cron_lock_active AND cron_lock_expires_at>now()'), '1');
  for(const obstruction of ['archived','missing','null','zero','negative']) {
    reset();seed();
    if(obstruction==='archived') sql(`UPDATE sites SET archived_at=now() WHERE id='${site}'`);
    else if(obstruction==='missing') sql(`DELETE FROM billing WHERE site_id='${site}'`);
    else sql(`UPDATE billing SET credits_available=${{null:'NULL',zero:'0',negative:'-1'}[obstruction]} WHERE site_id='${site}'`);
    const before=evidence();assert.equal(claim(),null,obstruction);assert.equal(evidence(),before);
    sql(`UPDATE sites SET archived_at=NULL; INSERT INTO billing VALUES('${site}',0.0001)
      ON CONFLICT(site_id) DO UPDATE SET credits_available=EXCLUDED.credits_available;`);
    assert.equal(claim().run.requirementId,requirement,'recharge restores eligibility');
  }
  for(const obstruction of ['archived','zero']) {
    reset();seed();
    sql(`INSERT INTO requirements(id,site_id,user_id,status,created_at,updated_at,metadata)
      SELECT gen_random_uuid(),'${badSite}','${user}','backlog','2026-09-01','2026-09-01','{}' FROM generate_series(1,1001);`);
    sql(obstruction==='archived'?`UPDATE sites SET archived_at=now() WHERE id='${badSite}'`:
      `UPDATE billing SET credits_available=0 WHERE site_id='${badSite}'`);
    assert.equal(claim().run.requirementId,requirement,'ineligible rows cannot fill candidate window');
    assert.equal(sql('SELECT count(*) FROM remote_instances'),'1');
  }
  // Candidate was visible before a mapping lock wait; a second connection changes
  // site/billing before that wait ends. The locked recheck must see the change.
  for(const obstruction of ['archived','zero','missing']) {
    reset();seed();const initial=claim();
    sql('UPDATE requirements SET cron_lock_active=false,cron_lock_expires_at=NULL,cron_lock_run_id=NULL');
    const before=evidence();
    const holder=connection(`SET application_name='cron-admission-holder'; BEGIN;
      SELECT requirement_id FROM harness_requirement_runs WHERE requirement_id='${requirement}' FOR UPDATE;\n`);
    await waitFor(()=>sql("SELECT count(*) FROM pg_stat_activity WHERE application_name='cron-admission-holder' AND state='idle in transaction'")==='1');
    const worker=connection("SET application_name='cron-admission-worker'; SET statement_timeout='10s'; "+claimSql+'\n');worker.child.stdin.end();
    await waitFor(()=>sql("SELECT count(*) FROM pg_stat_activity WHERE application_name='cron-admission-worker' AND wait_event_type='Lock'")==='1');
    holder.child.stdin.end((obstruction==='archived'?`UPDATE sites SET archived_at=now() WHERE id='${site}';`:
      obstruction==='missing'?`DELETE FROM billing WHERE site_id='${site}';`:
      `UPDATE billing SET credits_available=0 WHERE site_id='${site}';`)+' COMMIT;\n');
    await holder.result;assert.equal(await worker.result,'','stale candidate rejected after lock wait');
    assert.equal(evidence(),before,'skip does not mutate ownership or leases');
    sql(`UPDATE sites SET archived_at=NULL; INSERT INTO billing VALUES('${site}',20)
      ON CONFLICT(site_id) DO UPDATE SET credits_available=20;`);
    assert.equal(claim().run.sessionId,initial.run.sessionId,'recharge retains session and generation');
  }
  // Real billing renewal, not a success-only stub: the scheduler must neither
  // renew a zero balance itself nor leave a durable hold after renewal succeeds.
  reset();seed();
  sql('DROP TABLE billing; ALTER TABLE sites ADD COLUMN name text, ADD COLUMN user_id uuid;');
  const billingFixture=readFileSync(join(root,'src/lib/services/billing/__tests__/credit-fixture.sql'),'utf8')
    .replace(/CREATE ROLE [^;]+;/g,'').replace('CREATE SCHEMA auth;','')
    .replace(/CREATE TABLE public.sites\([^;]+;/,'');
  sql(billingFixture);
  for(const name of ['20261003230000_credit_buckets_and_monthly_reset.sql',
    '20261003230001_stripe_plan_credit_reset.sql','20261003230002_classified_credit_operations.sql',
    '20261005230000_exact_credit_accounting_precision.sql','20261007003000_remove_signup_credit_bonus.sql',
    '20261007180000_annual_subscription_credit_periods.sql','20261007180001_subscription_checkout_leases.sql',
    '20261008210000_preserve_canceled_subscription_credit_usage.sql']) load(name);
  sql(`SELECT initialize_site_billing('${site}'); UPDATE billing SET plan='commission',
    plan_credits_available=0,purchased_credits_available=0,legacy_credits_available=0,credits_available=0,
    plan_credit_period_start=now()-interval '2 months',plan_credit_period_end=now()-interval '1 month',
    plan_credit_anchor=NULL WHERE site_id='${site}';`);
  const balanceBefore=sql('SELECT to_jsonb(b) FROM billing b');
  assert.equal(claim(),null,'stored zero balance is skipped even when renewal is due');
  assert.equal(sql('SELECT to_jsonb(b) FROM billing b'),balanceBefore,'admission does not invoke lazy renewal');
  const renewed=JSON.parse(sql(`SELECT renew_site_plan_credits('${site}')`));
  assert.equal(renewed.success,true);assert.ok(Number(renewed.credits_available)>0);
  const renewedBalance=sql('SELECT to_jsonb(b) FROM billing b');
  const admitted=claim().run;
  assert.equal(admitted.requirementId,requirement,'real monthly renewal restores admission');
  assert.equal(sql('SELECT to_jsonb(b) FROM billing b'),renewedBalance,'claim does not debit or alter billing');
  sql(`ALTER TABLE harness_sessions ADD COLUMN sandbox_cleanup_token uuid;
    ALTER TABLE requirements ADD COLUMN budget numeric;
    CREATE TABLE sandbox_billing_resources(sandbox_name text,site_id uuid,owner_kind text,owner_id uuid);
    CREATE TABLE sandbox_billing_sessions(sandbox_name text,credits_charged numeric);`);
  load('20261014050000_agent_requirement_credit_reservation.sql');
  load('20261014230000_openrouter_actual_cost_ledger.sql');
  load('20261014230001_agent_actual_cost_settlement.sql');
  const billingSql=name=>sql(readFileSync(join(root,'src/lib/services/billing/__tests__',name),'utf8'));
  billingSql('image-trial-fixture.sql');
  load('20261009040000_one_monthly_credit_per_addon.sql');
  load('20261009070000_preserve_paid_addon_credit_windows.sql');
  billingSql('wallet-reservation-model-trial-fixture.sql');
  load('20261022000000_image_generation_credit_reservations.sql');
  load('20261118230000_withdrawable_credit_consumption.sql');
  load('20261118230001_withdrawable_credit_reservations.sql');
  const recovery=readFileSync(join(root,'supabase/migrations/20261026020000_requirement_economic_recovery.sql'),'utf8');
  sql(recovery.slice(recovery.indexOf('CREATE FUNCTION public.requirement_budget_observation('),
    recovery.indexOf('CREATE OR REPLACE FUNCTION public.evaluate_requirement_cycle_budget(')));
  // Exercise the preflight and all five candidates together, against the same
  // real scheduler, account, ledger and session fixture. No outbound transport.
  sql(`ALTER TABLE instance_logs ADD COLUMN user_id uuid;
    CREATE TABLE instance_pending_work(id uuid PRIMARY KEY,instance_id uuid,site_id uuid,user_id uuid,
      status text,created_at timestamptz,claimed_at timestamptz,actor_verified boolean);`);
  load('20260921183000_load_ready_pending_work.sql');
  const preflight=readFileSync(join(root,'supabase/tests/autonomy_preflight.sql'),'utf8');
  sql(`INSERT INTO instance_pending_work(id,instance_id,site_id,user_id,status,created_at,claimed_at,actor_verified)
    SELECT gen_random_uuid(),'${admitted.instanceId}','${site}','${user}','claimed',now(),now(),true FROM generate_series(1,2);`);
  assert.throws(()=>sql(preflight),/Multiple pending claims/);
  assert.equal(sql("SELECT count(*) FROM instance_pending_work WHERE status='claimed'"),'2');
  sql('TRUNCATE instance_pending_work');
  sql(preflight);
  const candidates=['20261223210000_requirement_operation_budget.sql','20261223213000_requirement_checkpoint_handoff.sql',
    '20261224001000_assistant_history_segments.sql','20261224002000_pending_work_signals.sql',
    '20261224003000_assistant_search_receipts.sql'];
  const beforeUpgrade=evidence();
  for(const name of candidates) load(name);
  assert.equal(evidence(),beforeUpgrade,'migration must preserve admitted work');
  const transfer=(mode,runId,version='NULL',capacity=10)=>`SELECT transfer_requirement_checkpoint('${requirement}','${runId}',${admitted.executionGeneration},
    '${admitted.sessionId}','${site}','${user}','${admitted.instanceId}','${mode}',${version},${capacity});`;
  const started=JSON.parse(sql(transfer('start',admitted.runId)));
  assert.equal(started.state,'acquired');
  assert.equal(JSON.parse(sql(transfer('start',admitted.runId))).state,'denied');
  const snapshot={id:admitted.sessionId,version:0,status:'queued',request:{objective:'Offline handoff',requirementId:requirement,
    repository:{url:'https://example.test/repository'},limits:{maxTurns:10,maxOutputTokens:1024,maxTotalTokens:10000,maxActiveMs:30000}},
    messages:[],turns:0,allocatedTokens:0,activeMs:0,uncertainOperations:[],createdAt:new Date(0).toISOString(),updatedAt:new Date(0).toISOString()};
  sql(`INSERT INTO harness_sessions(id,site_id,user_id,snapshot) VALUES('${admitted.sessionId}','${site}','${user}','${JSON.stringify(snapshot)}');
    SELECT claim_harness_session('${admitted.sessionId}','${site}','offline',300);`);
  assert.throws(()=>sql(transfer('offer',started.run_id,1)),/Checkpoint not available/);
  sql(`UPDATE requirements SET budget=0.10 WHERE id='${requirement}';`);
  const debit=`SELECT deduct_requirement_tool_credits('${requirement}','${started.run_id}',${admitted.executionGeneration},
    '${admitted.sessionId}','${site}',0.10,'web_search','offline','{}');`;
  const debits=[0,1].map(()=>connection(debit+'\n'));
  for(const client of debits) client.child.stdin.end();
  const payments=await Promise.all(debits.map(async client=>JSON.parse(await client.result)));
  assert.equal(payments.filter(result=>result.success).length,1);
  assert.equal(payments.filter(result=>result.state==='requirement_budget_insufficient').length,1);
  assert.equal(sql(`SELECT count(*) FROM credit_transactions WHERE metadata->>'requirement_id'='${requirement}'`),'1');
  const reserve=`SELECT reserve_requirement_inference_v2('${requirement}','${started.run_id}',${admitted.executionGeneration},
    '${admitted.sessionId}','${id(701)}',0.10);`;
  assert.equal(JSON.parse(sql(reserve)).state,'requirement_budget_insufficient');
  sql(`UPDATE requirements SET budget=0.20 WHERE id='${requirement}';`);
  assert.equal(JSON.parse(sql(reserve)).state,'reserved');
  assert.equal(JSON.parse(sql(reserve)).state,'reserved');
  assert.equal(sql('SELECT count(*) FROM harness_model_credit_reservations'),'1');
  sql(`SELECT cancel_harness_model_reservation('${admitted.sessionId}','${id(701)}','predispatch');`);
  const ledger = () => sql(`SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM credit_transactions t
    WHERE metadata->>'requirement_id'='${requirement}'`);
  const beforeTransfer=ledger();
  sql(`SELECT release_harness_session('${admitted.sessionId}','${site}','offline');`);
  assert.throws(()=>sql(transfer('offer',started.run_id,2)),/Checkpoint not available/);
  const offered=JSON.parse(sql(transfer('offer',started.run_id,1)));
  assert.equal(offered.state,'offered'); assert.equal(claim(),null);
  const racers=[0,1].map(()=>connection(transfer('consume',offered.run_id,1)+'\n'));
  for(const racer of racers) racer.child.stdin.end();
  const results=await Promise.all(racers.map(async racer=>JSON.parse(await racer.result)));
  assert.deepEqual(results.map(result=>result.state).sort(),['acquired','denied']);
  const next=results.find(result=>result.state==='acquired');
  assert.equal(JSON.parse(sql(transfer('offer',next.run_id,1))).state,'denied','cannot recycle the consumed revision');
  const advance = () => Number(sql(`SELECT claim_harness_session('${admitted.sessionId}','${site}','offline',300)->>'version';
    DO $$ BEGIN PERFORM release_harness_session('${admitted.sessionId}','${site}','offline'); END $$;`));
  const v=advance(); assert.equal(v,2);
  // Competing admissions must yield the exact lease, not replace or undo the
  // checkpoint. Roll back each isolated scenario to rehearse the next one.
  const yielded = (setup,capacity) => {
    const before=evidence();
    const output=sql(`BEGIN; ${setup} ${transfer('offer',next.run_id,v,capacity)}
      SELECT cron_lock_active FROM requirements WHERE id='${requirement}'; ROLLBACK;`).split('\n');
    assert.equal(JSON.parse(output[0]).state,'yielded');
    assert.equal(output[1],'f'); assert.equal(evidence(),before);
  };
  yielded(`INSERT INTO requirements(id,site_id,user_id,status,created_at,updated_at,metadata)
    VALUES('${id(81)}','${site}','${user}','backlog','2026-09-01','2026-09-01','{}');`,1);
  yielded(`UPDATE billing SET account_balance=-credits_available WHERE site_id='${site}';`,10);
  // An in-progress action already blocks ownership. A completed command
  // still awaits application and must yield via the command queue itself.
  yielded(`INSERT INTO instance_logs(id,site_id,instance_id,log_type,trusted_user_action,details)
    VALUES('${id(82)}','${site}','${admitted.instanceId}','user_action',true,'{"status":"completed"}');
    INSERT INTO requirement_commands(requirement_id,action_id,patch,revision) VALUES('${requirement}','${id(82)}','{}',1);`,10);
  const beforeLost=evidence();
  assert.equal(JSON.parse(sql(`BEGIN; ${transfer('offer',next.run_id,v)} ROLLBACK;`)).state,'offered');
  assert.equal(evidence(),beforeLost,'worker lost before commit');
  const handoff=JSON.parse(sql(transfer('offer',next.run_id,v)));
  assert.equal(handoff.state,'offered');
  assert.equal(JSON.parse(sql(transfer('offer',next.run_id,v))).state,'denied','lost offer acknowledgement');
  assert.equal(JSON.parse(sql(transfer('consume',handoff.run_id,v))).state,'acquired');
  assert.equal(JSON.parse(sql(transfer('consume',handoff.run_id,v))).state,'denied','lost consume acknowledgement');
  const currentRun=sql(`SELECT cron_lock_run_id FROM requirements WHERE id='${requirement}'`);
  assert.equal(advance(),3);
  sql(`UPDATE requirements SET metadata=metadata||'{"user_paused":true}' WHERE id='${requirement}';`);
  assert.equal(JSON.parse(sql(transfer('offer',currentRun,3))).state,'denied');
  assert.equal(ledger(),beforeTransfer,'no debits, refunds or new reservations during transfer');
  assert.equal(sql(`SELECT count(*) FROM requirement_status WHERE requirement_id='${requirement}'`),'0');
  console.log('PASS native PostgreSQL: admission, recharge/real renewal, pre-LIMIT filtering, locked rechecks, migration identity/ACLs, exclusive checkpoint transfer');
} finally {
  if(existsSync(join(directory,'data/postmaster.pid'))) run('pg_ctl',['-D',join(directory,'data'),'-m','fast','-w','stop']);
  rmSync(directory,{recursive:true,force:true});
}