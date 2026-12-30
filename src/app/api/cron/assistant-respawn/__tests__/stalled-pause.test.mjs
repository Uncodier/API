import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { before, after, beforeEach, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

describe('stale watchdog transaction', () => {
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
  before(async () => {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table remote_instances(id uuid primary key, site_id uuid, is_archived boolean default false);
      create table instance_logs(id uuid primary key default gen_random_uuid(), instance_id uuid, site_id uuid, user_id uuid,
        log_type text, level text, message text, trusted_user_action boolean default false, details jsonb, parent_log_id uuid, created_at timestamptz default now());
      create table instance_plans(instance_id uuid, site_id uuid, status text, metadata jsonb);
      create table instance_nodes(id uuid primary key, instance_id uuid not null, site_id uuid not null,
        parent_node_id uuid references instance_nodes, type text not null, status text not null, prompt jsonb, result jsonb, settings jsonb,
        created_at timestamptz not null, updated_at timestamptz not null);
      create table instance_node_contexts(id uuid primary key default gen_random_uuid(), target_node_id uuid not null references instance_nodes,
        context_node_id uuid not null references instance_nodes, type text, site_id uuid not null, unique(target_node_id,context_node_id));
      create table instance_pending_work(id uuid default gen_random_uuid(), instance_id uuid, status text, created_at timestamptz default now(), claimed_at timestamptz);`);
    for (const file of ['20260921183000_load_ready_pending_work.sql','20261203010000_pause_stalled_assistant_turn.sql',
      '20261210021000_pause_stalled_assistant_recovery.sql','20261230061000_ask_review_pause.sql']) {
      await db.exec(await readFile(new URL(`../../../../../../supabase/migrations/${file}`, import.meta.url), 'utf8'));
    }
    await db.query('insert into remote_instances(id,site_id) values($1,$2)', [instance,site]);
  });
  after(() => db.close());
  beforeEach(async () => {
    await db.exec('truncate instance_logs, instance_pending_work, instance_plans, instance_nodes, instance_node_contexts');
    await db.query(`insert into instance_logs(id,instance_id,site_id,user_id,created_at,details,trusted_user_action,log_type)
      values($1,$2,$3,$4,$5,$6,true,'user_action')`, [action,instance,site,user,expired,details()]);
  });
  it('is fenced, rolls back with the notice and releases real pending-work admission once', async () => {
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
    const notice = (await db.query('select message,details from instance_logs where parent_log_id=$1',[action])).rows;
    assert.equal(notice.length,1); assert.equal(notice[0].details.user_log_id,action);
    assert.match(notice[0].message,/completion was not confirmed/i);
    assert.doesNotMatch(notice[0].message,/new request|retry|send again/i);
    assert.deepEqual(await ready(),[{status:'claimed'}]); assert.deepEqual(await ready(),[]);
    // Independent stale-turn fixtures must not inherit the previous notice's heartbeat.
    await db.exec('delete from instance_logs where parent_log_id is not null');
    await set({...snap,execution:{callerSource:'interactive',connectorIdHint:randomUUID()}}); assert.equal(await pause(),'paused_session_required');
    await db.exec('delete from instance_logs where parent_log_id is not null');
    await set({...snap,execution:{},respawnCount:5}); assert.equal(await pause(),'paused_recovery_limit');
  });

  const {inFlightSince, inFlightKind, ...base} = snap;
  const pending = {...base, inFlight:false, settledRecovery:'context', settledTurnPending:true, execution:{}};
  const recent = () => new Date(Date.now() - 60000).toISOString();
  for (const field of ['objective','review']) it(`pauses a stranded ${field} inference without claiming it again`,async()=>{
    const state={...snap,execution:{executionMode:'direct',askReview:'v2'},[field]:{status:'running',eventId:randomUUID()}};
    await set({...state,lastActivityAt:recent()});
    assert.equal(await pause(),'skipped_changed_checkpoint');
    await set(state);
    assert.equal(await pause(),'paused_execution_interrupted');
    assert.equal(await pause(),'skipped_changed_checkpoint');
    assert.equal((await db.query('select id from instance_logs where parent_log_id=$1',[action])).rows.length,1);
  });
  it('treats both scheduled retries and their post-deadline grace as live', async () => {
    for (const state of [pending, {...snap, stepRetry:{stepId:'test-step',state:'permitted'}}]) {
      for (const deadline of [new Date(Date.now() + 3600000).toISOString(), recent()]) {
        await set({...state, retryNotBefore:deadline}); assert.equal(await pause(),'skipped_changed_checkpoint');
      }
    }
    assert.equal((await db.query("select count(*)::int n from instance_logs where log_type='agent_action'")).rows[0].n, 0);
  });

  for (const [name,state] of [
    ['stranded public handoff',pending],
    ['stranded private checkpoint after begin', {...base,inFlight:false,settledRecovery:'context'}],
    ['stranded private connector checkpoint', {...base,inFlight:false,settledRecovery:'context',
      execution:{callerSource:'interactive', connectorIdHint:randomUUID()}}],
    ['abandoned public evidence report',{...snap,execution:{},settledRecovery:'evidence_only'}],
    ['abandoned in-flight contextual attempt',{...snap,execution:{},settledRecovery:'context'}],
  ]) it(`pauses a ${name} once without replay instructions or lost evidence`, async () => {
    await set(state); assert.equal(await pause(), 'paused_execution_interrupted');
    assert.equal(await pause(), 'skipped_changed_checkpoint');
    const notice = (await db.query('select message,details from instance_logs where parent_log_id=$1', [action])).rows;
    assert.equal(notice.length,1); assert.equal(notice[0].details.user_log_id, action);
    assert.match(notice[0].message, /could not confirm/i); assert.doesNotMatch(notice[0].message,/new request|retry|send again/i);
    assert.deepEqual((await db.query('select details from instance_logs where id=$1',[action])).rows[0].details.assistant_recovery,state);
  });

  it('never pauses a regular public checkpoint, changed handoff, node, plan or fresh streaming log', async () => {
    for (const state of [{...base,execution:{},inFlight:false,settledRecovery:'context'},
      {...pending,revision:randomUUID()}, {...pending,lastActivityAt:recent()}, {...pending,lease_token:randomUUID()},
      {...pending,execution:{instanceNodeId:randomUUID()}}, {...snap,inFlightKind:'plan',settledRecovery:'context'}]) {
      await set(state); assert.equal(await pause(), 'skipped_changed_checkpoint');
    }
    await set(pending);
    await db.query("insert into instance_logs(instance_id,site_id,log_type,details,created_at) values ($1,$2,'thinking',$3,$4)",
      [instance,site,{last_activity_at:recent()},expired]);
    assert.equal(await pause(), 'skipped_changed_checkpoint');
  });

  it('uses only an independently admitted Gear turn’s own activity and never delivers to its channel', async () => {
    const gear = {...snap,execution:{agentType:'gear',executionMode:'direct'},settledRecovery:'evidence_only'};
    const independent = async state => db.query('update instance_logs set details=$1 where id=$2',
      [{...JSON.parse(details(state)),gear_independent_turn:true},action]);
    await db.query("insert into instance_logs(instance_id,site_id,log_type,trusted_user_action) values ($1,$2,'user_action',true)", [instance,site]);
    for (const state of [{...gear,execution:{}}, {...gear,execution:{agentType:'gear'}},
      {...gear,toolObservations:[{observedAt:recent()}]}, {...gear,settledRecovery:undefined,respawnCount:5}]) {
      await independent(state); assert.equal(await pause(),'skipped_changed_checkpoint');
    }
    await independent(gear); assert.equal(await pause(),'paused_execution_interrupted');
    assert.equal((await db.query('select count(*)::int n from instance_logs where parent_log_id=$1',[action])).rows[0].n,1);
  });

  describe('current node only; never a node or plan writer', () => {
    const [node, source, parent, response, request] = Array.from({length:5}, () => randomUUID());
    const hash = createHash('sha256').update('confirmed canonical input fingerprint').digest('hex');
    const state = {...snap, execution:{instanceNodeId:node,customTools:[],useSdkTools:false}, nodeFingerprint:hash,
      respawnCount:2, toolObservations:[{name:'publish',outcome:'unknown',args:'{}',observedAt:expired}]};
    const save = (s = state, more = {}) => db.query('update instance_logs set details=$1 where id=$2',
      [{status:'running',instance_node_id:node,request_id:request,assistant_recovery:s,...more},action]);
    const inspect = async (generation = 2) => (await db.query('select public.inspect_stalled_assistant_node($1,$2,$3,$4,$5,$6,$7) g',
      [...ids,node,generation])).rows[0].g;
    const version = async (generation) => (await inspect(generation))?.version ?? null;
    const pauseNode = async (v, params = [...ids,node,2,hash,v]) => (await db.query(
      'select public.pause_stalled_assistant_turn($1,$2,$3,$4,$5,$6,$7,$8,$9) result',params)).rows[0].result;
    const skipped = 'skipped_changed_checkpoint';
    const nodes = async () => (await db.query('select * from instance_nodes order by id')).rows;
    beforeEach(async () => {
      await db.query(`insert into instance_nodes(id,instance_id,site_id,parent_node_id,type,status,created_at,updated_at)
        values($1,$5,$6,null,'response','completed',$7,$7),($2,$5,$6,null,'response','completed',$7,$7),
        ($3,$5,$6,$2,'publish','running',$7,$7),($4,$5,$6,$3,'response','running',$7,$7)`, [source,parent,node,response,instance,site,expired]);
      await db.query("insert into instance_node_contexts(target_node_id,context_node_id,type,site_id) values($1,$2,'content',$3)",[node,source,site]);
      await save();
    });

    for (const [name,fields] of [
      ['initial in-flight crash',{respawnCount:0}],
      ['deferred evidence handoff',{inFlight:false,inFlightKind:undefined,inFlightSince:undefined,settledRecovery:'evidence_only',settledTurnPending:true}],
      ['stranded evidence report',{settledRecovery:'evidence_only',continuation:{responseNodeIds:[response]}}],
      ['after saving the report',{inFlight:false,inFlightKind:undefined,inFlightSince:undefined,settledRecovery:'evidence_only'}],
    ]) it(`atomically pauses the ${name} and admits pending work exactly once`, async () => {
      const checkpoint = {...state,...fields}; await save(checkpoint);
      if (fields.respawnCount === 0) await db.query('delete from instance_nodes where id=$1',[response]);
      await db.query("insert into instance_pending_work(instance_id,status) values($1,'pending')",[instance]);
      await db.query("insert into instance_plans values ($1,$2,'pending','{}')",[instance,site]);
      const before = await nodes(), v = await version(checkpoint.respawnCount); assert.match(v,/^[a-f0-9]{64}$/);
      const params = [...ids,node,checkpoint.respawnCount,hash,v];
      assert.deepEqual(await ready(),[]); assert.equal(await pause(),skipped); // Unfenced legacy signature is never enough.
      assert.equal(await pauseNode(v,params),'paused_execution_interrupted'); assert.equal(await pauseNode(v,params),skipped);
      assert.deepEqual((await db.query('select details from instance_logs where id=$1',[action])).rows[0].details,{
        status:'paused',instance_node_id:node,request_id:request,recovery_pause_reason:'execution_interrupted',
        assistant_recovery:JSON.parse(JSON.stringify(checkpoint)) });
      const notice = (await db.query('select message,details from instance_logs where parent_log_id=$1',[action])).rows;
      assert.equal(notice.length,1); assert.equal(notice[0].details.request_id,request); assert.equal(notice[0].details.user_log_id,action);
      assert.match(notice[0].message,/could not confirm/); assert.doesNotMatch(notice[0].message,/retry|send again/);
      assert.deepEqual(await nodes(),before); assert.deepEqual((await db.query('select status,metadata from instance_plans')).rows,[{status:'pending',metadata:{}}]);
      assert.deepEqual(await ready(),[{status:'claimed'}]); assert.deepEqual(await ready(),[]);
    });

    it('requires all owner, action, generation and node fences, even for a valid graph version', async () => {
      const v = await version(); const params = [...ids,node,2,hash,v];
      for (const [index,wrong] of [0,1,2,3,4,5].map(i=>[i,randomUUID()]).concat([[6,0],[6,null],[7,'0'.repeat(64)],[8,null]])) {
        assert.equal(await pauseNode(v,params.map((p,i) => i === index ? wrong : p)),skipped);
      }
      for (const patch of [{lease_token:randomUUID()}, {inFlightKind:'plan'}, {inFlightKind:undefined},
        {inFlight:false,inFlightKind:undefined}, {settledRecovery:'context'}, {nodeFingerprint:undefined},
        {execution:{instanceNodeId:source}}, {continuation:{responseNodeIds:[source]}}]) {
        await save({...state,...patch}); assert.equal(await pauseNode(v),skipped);
      }
      for (const more of [{instance_node_id:randomUUID()},{instance_node_id:undefined},{status:'cancelled'},{status:'completed'},{gear_independent_turn:true}]) {
        await save(state,more); assert.equal(await pauseNode(v),skipped);
      }
      await save(); await db.query("insert into instance_plans values($1,$2,'paused',$3)",[instance,site,{requirement_id:randomUUID()}]);
      assert.equal(await pauseNode(v),skipped); await db.exec('delete from instance_plans');
      await db.query("insert into instance_logs(instance_id,site_id,user_id,trusted_user_action,log_type) values($1,$2,$3,true,'user_action')",[instance,site,randomUUID()]);
      assert.equal(await pauseNode(v),skipped);
      assert.equal((await db.query('select count(*)::int n from instance_logs where parent_log_id=$1',[action])).rows[0].n,0);
    });

    it('rejects edits made between canonical fingerprinting and the pause without relying on updated_at', async () => {
      for (const [sql,args] of [
        ["update instance_nodes set prompt='{}' where id=$1",[node]],
        ["update instance_nodes set result='{}' where id=$1",[source]],
        ["update instance_nodes set settings='{}' where id=$1",[parent]], // implicit parent, no explicit link
        ["update instance_node_contexts set type='prompt' where target_node_id=$1",[node]],
        ["insert into instance_node_contexts(target_node_id,context_node_id,type,site_id) values($1,$2,'prompt',$3)",[node,parent,site]],
        ['delete from instance_node_contexts where target_node_id=$1 and context_node_id=$2',[node,parent]],
      ]) {
        const v = await version(); await db.query(sql,args);
        assert.notEqual(await version(),v); assert.equal(await pauseNode(v),skipped);
      }
      for (const [sql,args] of [
        ["update instance_nodes set status='cancelled' where id=$1",[source]],
        ["update instance_nodes set status='pending' where id=$1",[node]],
        ['update instance_nodes set instance_id=$1 where id=$2',[randomUUID(),parent]],
        ['update instance_nodes set site_id=$1 where id=$2',[randomUUID(),source]],
        ['update instance_node_contexts set site_id=$1 where target_node_id=$2',[randomUUID(),node]],
      ]) {
        const v = await version(); await db.exec('begin');
        try { await db.query(sql,args); assert.equal(await version(),null); assert.equal(await pauseNode(v),skipped); }
        finally { await db.exec('rollback'); }
      }
    });

    it('leaves live writers, pending outputs and sleeping workers alone; conserves the post-wake grace', async () => {
      const v = await version();
      for (const patch of [{lastActivityAt:recent()}, {inFlightSince:recent()}, {retryNotBefore:recent()},
        {inFlight:false,inFlightKind:undefined,settledRecovery:'evidence_only',settledTurnPending:true,retryNotBefore:new Date(Date.now()+3600000).toISOString()},
        {toolObservations:[{observedAt:recent()}]}]) {
        await save({...state,...patch}); assert.equal(await pauseNode(v),skipped);
      }
      await save(); await db.query('update instance_nodes set updated_at=$1 where id=$2',[recent(),response]);
      assert.equal(await version(),v); assert.equal(await pauseNode(v),skipped); // output streaming need not change inputs
      for (const status of ['pending','stopped','cancelled']) {
        await db.query('update instance_nodes set status=$1,updated_at=$2 where id=$3',[status,expired,response]);
        assert.equal(await pauseNode(v),skipped);
      }
      await db.query("update instance_nodes set status='running' where id=$1",[response]);
      await db.query('update instance_nodes set updated_at=$1 where id=$2',[recent(),node]);
      assert.equal(await pauseNode(await version()),skipped);
      await db.query('update instance_nodes set updated_at=$1 where id=$2',[expired,node]);
      await db.query("insert into instance_logs(instance_id,site_id,log_type,details,created_at) values ($1,$2,'thinking',$3,$4)",
        [instance,site,{last_activity_at:recent()},expired]);
      assert.equal(await pauseNode(await version()),skipped);
      assert.equal((await db.query('select details->>\'status\' s from instance_logs where id=$1',[action])).rows[0].s,'running');
    });

    it('restricts the graph witness and fenced pause to service role', async () => {
      for (const fn of ['inspect_stalled_assistant_node(uuid,uuid,uuid,uuid,uuid,uuid,integer)','pause_stalled_assistant_turn(uuid,uuid,uuid,uuid,uuid,uuid,integer,text,text)']) {
        for (const role of ['anon','authenticated','service_role'])
          assert.equal((await db.query("select has_function_privilege($1,$2,'execute') ok",[role,fn])).rows[0].ok, role === 'service_role');
      }
    });

    it('never attests a truncated or oversized input graph', async () => {
      const before = await version();
      await db.query("update instance_nodes set prompt=to_jsonb(repeat('x',2097153)) where id=$1",[node]);
      assert.equal(await inspect(),null); assert.equal(await pauseNode(before),skipped);
      await db.query('update instance_nodes set prompt=null where id=$1',[node]);
      await db.query(`WITH new_inputs AS (INSERT INTO instance_nodes(id,instance_id,site_id,type,status,created_at,updated_at)
        SELECT gen_random_uuid(),$1,$2,'response','completed',$4,$4 FROM generate_series(1,64) RETURNING id)
        INSERT INTO instance_node_contexts(target_node_id,context_node_id,type,site_id) SELECT $3,id,'content',$2 FROM new_inputs`,[instance,site,node,expired]);
      assert.equal(await inspect(),null); assert.equal(await pauseNode(before),skipped);
    });
  });
});