import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PGlite } from '@electric-sql/pglite';
import { withSocketPostgres } from './socket-postgres.mjs';

// Run the API migration unchanged. Only the external Auth / HR schema is a
// fixture: canonical RPC doubles return deliberately over-rich domain records.
// No deployed DB, developer cluster, or environment credentials are used.
const migration = new URL('../../../../supabase/migrations/20261207020000_hr_mcp_bridge.sql', import.meta.url);
const protectedSessionMigration = new URL('20261120233000_assistant_lead_bulk_operations.sql', migration);
const db = new PGlite();
const [site, actor, instance, employee, location, punch, contract, correction] = Array.from({ length: 8 }, () => randomUUID());
const privateText = `private-${randomUUID()}`;
const instant = '2026-01-02T03:04:05.123456Z';
const execution = { catalogUserSession: true, callerSource: 'interactive', executionMode: 'direct' };
const recovery = { version: 1, respawnCount: 0, inFlight: true, inFlightKind: 'turn', execution };
const trusted = { status: 'running', lead_bulk_user_session:true, assistant_recovery: recovery };
let action;

const foundation = `
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema auth; create schema fixture;
  create schema attendance_private;
  create table attendance_private.pay_calendars(site_id uuid primary key,zone text,currency text);
  create table attendance_private.pay_terms(site_id uuid,id uuid primary key,employee_id uuid,starts date,ends date,rate numeric);
  create table public.attendance_employees(site_id uuid,id uuid,display_name text,employment_active boolean default true,location_id uuid,primary key(site_id,id));
  create table attendance_private.invites(site_id uuid,email text,employee_id uuid);
  create table attendance_private.pay_templates(site_id uuid,label text,id uuid);
  -- Record scheduling without a background worker or wall-clock sleep. Tests
  -- execute the installed job command as the migration owner to prove cleanup.
  create schema cron;
  create table cron.job(jobid bigint generated always as identity, jobname text unique, schedule text, command text);
  create function cron.schedule(text,text,text) returns bigint language sql as $$
    insert into cron.job(jobname,schedule,command) values ($1,$2,$3) returning jobid $$;
  create table auth.users(id uuid primary key, is_anonymous boolean default false, banned_until timestamptz, deleted_at timestamptz);
  create table sites(id uuid primary key, user_id uuid, archived_at timestamptz);
  create table site_members(id uuid primary key default gen_random_uuid(), site_id uuid, user_id uuid, role text, restricted boolean default false, effective_access boolean default true);
  create table site_ownership(site_id uuid primary key, user_id uuid);
  create table remote_instances(id uuid primary key, site_id uuid, user_id uuid, is_archived boolean default false);
  create table instance_logs(id uuid primary key, site_id uuid, user_id uuid, instance_id uuid, log_type text,
    trusted_user_action boolean, details jsonb, message text, created_at timestamptz default clock_timestamp());
  create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim',true),''),
    nullif(current_setting('request.jwt.claims',true),''))::jsonb $$;
  create function auth.uid() returns uuid language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),auth.jwt()->>'sub')::uuid $$;
  create function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),auth.jwt()->>'role') $$;
  create function site_user_has_effective_access(uuid,uuid) returns boolean language sql stable as $$ select effective_access from public.site_members where site_id=$1 and user_id=$2 $$;
  create function current_user_site_role(uuid) returns text language sql stable as $$ select role from public.site_members where site_id=$1 and user_id=auth.uid() $$;
  create function current_user_has_site_location_restrictions(uuid) returns boolean language sql stable as $$ select restricted from public.site_members where site_id=$1 and user_id=auth.uid() $$;
  create function attendance_is_admin(uuid) returns boolean language sql stable as $$ select public.current_user_site_role($1) in ('owner','admin')
    and not public.current_user_has_site_location_restrictions($1) $$;
  create table fixture.effects(kind text, args jsonb);
  create table fixture.fault(target uuid primary key);
  create function fixture.check_actor(uuid) returns void language plpgsql as $$ begin
    if $1 is distinct from '${site}' or auth.uid() is distinct from '${actor}' or auth.role() is distinct from 'authenticated'
      or auth.jwt()->>'sub' is distinct from '${actor}' or auth.jwt()->>'role' is distinct from 'authenticated'
      or auth.jwt() ? 'untrusted_marker' or current_setting('request.headers',true)::jsonb is distinct from '{}'::jsonb
      or current_setting('request.cookies',true)::jsonb is distinct from '{}'::jsonb then raise exception 'canonical actor mismatch'; end if;
  end $$;
`;

const directory = `
  create function attendance_org_directory(uuid,text,text,text,integer,integer) returns table(id uuid, display_name text, location_id uuid,
    job_title text, department text, employee_number text, manager_id uuid, needs_reassignment boolean, employment_active boolean)
    language plpgsql security definer as $$ begin perform fixture.check_actor($1);
    if $2='${privateText}' then raise exception '${privateText}'; end if;
    return query select '${employee}'::uuid,'${privateText}'::text,'${location}'::uuid,'${privateText}'::text,
      '${privateText}'::text,'${privateText}'::text,null::uuid,false,true; end $$;
  create function attendance_hr_roster(uuid,jsonb,boolean) returns jsonb language plpgsql security definer as $$ begin
    perform fixture.check_actor($1);
    if $3 then
      insert into fixture.effects values ('roster',$2);
      if $2->0->>'name'='Direct hire' then
        insert into public.attendance_employees values ($1,'${location}','Direct hire',true,null);
        insert into attendance_private.invites values ($1,$2->0->>'email','${location}');
      end if;
    end if;
    return (select jsonb_agg(case when value->>'email' is null then 'missing_email'
      when $3 then 'created' else 'new' end order by n) from jsonb_array_elements($2) with ordinality r(value,n)); end $$;
  create function hr_contracts(uuid,text,text,integer,uuid) returns jsonb language plpgsql security definer as $$ begin
    -- Mirror market-fit's pay_lock -> lock_site. This is NOT a concurrent-reader RPC.
    perform 1 from public.sites where id=$1 for update;
    perform fixture.check_actor($1); return jsonb_build_object('currency','USD','count',1,'rows',jsonb_build_array(jsonb_build_object(
      'id','${contract}','employee_id','${employee}','employee','${privateText}','rate',9999,'starts','2025-01-01','ends','9999-12-31','status','active'))); end $$;
  create function payroll_template_assign(uuid,uuid,uuid,date,date,numeric,text) returns uuid language plpgsql security definer as $$ begin
    perform fixture.check_actor($1);
    if exists(select from fixture.fault where target=$3) then raise exception '${privateText}' using detail='${privateText}',hint='${privateText}'; end if;
    insert into fixture.effects values ('contract',jsonb_build_array($1,$2,$3,$4,$5,$6,$7)); return '${contract}'; end $$;
`;

const receipt = `jsonb_build_object('id','${correction}','employeeId','${employee}','locationId','${location}',
  'requestedAt','${instant}','originalAt','${instant}','proposedAt','${instant}','action','in','punchId','${punch}',
  'reason','${privateText}','reviewReason','${privateText}','displayName','${privateText}','canReview',true)`;
const attendance = `
  create function attendance_open_shifts(uuid,uuid,integer) returns table(employee_id uuid,display_name text,location_id uuid,
    branch_name text,opened_at timestamptz,time_zone text,punch_id uuid) language plpgsql security definer as $$ begin
    perform fixture.check_actor($1); return query select '${employee}'::uuid,'${privateText}'::text,'${location}'::uuid,
    '${privateText}'::text,'${instant}'::timestamptz,'UTC'::text,'${punch}'::uuid; end $$;
  create function attendance_employee_punches(uuid,uuid,integer) returns jsonb language plpgsql security definer as $$ begin
    perform fixture.check_actor($1); return (select jsonb_agg(jsonb_build_object('id',case when $2='${employee}' then '${punch}'::uuid else $2 end,'action','in',
      'recordedAt','${instant}','branch','${privateText}','timeZone','UTC')) from generate_series(1,21-$3)); end $$;
  create function attendance_correction_queue(uuid,uuid,text,timestamptz,uuid) returns jsonb language plpgsql security definer as $$ begin
    perform fixture.check_actor($1); return (select jsonb_agg(${receipt} || '{"status":"pending"}'::jsonb) from generate_series(1,26)); end $$;
  create function attendance_request_admin_correction(uuid,uuid,timestamptz,text,uuid) returns jsonb language plpgsql security definer as $$ begin
    perform fixture.check_actor($1); insert into fixture.effects values ('request',jsonb_build_array($1,$2,$3,$4,$5));
    return ${receipt} || '{"status":"pending"}'::jsonb; end $$;
  create function attendance_review_correction(uuid,uuid,text,text) returns jsonb language plpgsql security definer as $$ begin
    perform fixture.check_actor($1); insert into fixture.effects values ('review',jsonb_build_array($1,$2,$3,$4));
    return ${receipt} || '{"status":"pending_adjustment"}'::jsonb; end $$;
`;

const dispatchSql = `select public.hr_mcp_dispatch($1,$2,$3,$4,$5,$6::jsonb,$7) as result`;
const signature = 'public.hr_mcp_dispatch(uuid,uuid,uuid,uuid,text,jsonb,boolean)';
async function as(role, fn) {
  return db.transaction(async tx => {
    await tx.exec(`set local role ${role}`);
    return fn(tx);
  });
}
async function call(op = 'employees.list', items = [{}], apply = false, opts = {}) {
  const args = [opts.site ?? site, opts.actor ?? actor, opts.instance ?? instance, opts.action ?? action, op, items === null ? null : JSON.stringify(items), apply];
  const invoke = async tx => (await tx.query(dispatchSql,args)).rows[0].result;
  return opts.tx ? invoke(opts.tx) : as(opts.role ?? 'service_role', invoke);
}
async function addAction(message = 'Look up the roster', details = trusted) {
  const id = randomUUID();
  await db.query(`insert into instance_logs (id,site_id,user_id,instance_id,log_type,trusted_user_action,details,message)
    values ($1,$2,$3,$4,'user_action',true,$5,$6)`, [id, site, actor, instance, details, message]);
  return id;
}
const effects = async () => (await db.query('select * from fixture.effects order by ctid')).rows;

async function install(exec) {
  await exec(foundation + directory + attendance + `
    revoke execute on all functions in schema public from public,anon,authenticated,service_role;
    grant execute on all functions in schema public to authenticated;
    grant usage on schema auth to service_role, authenticated;
    grant select, insert, update on instance_logs to authenticated;
  `);
  // Install the existing server-owned session guard, not a same-name trigger stub.
  await exec(await readFile(protectedSessionMigration, 'utf8'));
  await exec(await readFile(migration, 'utf8'));
  await exec(await readFile(new URL('20261227172000_hr_onboard.sql',migration),'utf8'));
}
before(() => install(sql => db.exec(sql)));
after(async () => { await db.close(); });
const seed = `truncate hr_mcp_previews,fixture.effects,fixture.fault,instance_logs,remote_instances,site_members,sites,site_ownership,auth.users;
    truncate attendance_private.pay_terms,attendance_private.pay_calendars,public.attendance_employees,attendance_private.invites,attendance_private.pay_templates;
    insert into attendance_private.pay_calendars values ('${site}','UTC','USD');
    insert into attendance_private.pay_terms values ('${site}','${contract}','${employee}','2025-01-01','9999-12-31',9999);
    insert into public.attendance_employees values ('${site}','${employee}','${privateText}');
    insert into auth.users(id) values ('${actor}');
    insert into sites values ('${site}','${actor}',null);
    insert into site_ownership values ('${site}','${actor}');
    insert into site_members(site_id,user_id,role) values ('${site}','${actor}','owner');
    insert into remote_instances(id,site_id,user_id) values ('${instance}','${site}','${actor}');`;
beforeEach(async () => {
  await db.exec(seed);
  action = await addAction();
});

test('only the service role can dispatch; even service_role cannot access drafts or call private routines directly', async () => {
  for (const role of ['anon','authenticated','service_role']) {
    const { rows: [acl] } = await db.query(`select has_function_privilege($1,$2,'execute') dispatch,
      has_function_privilege($1,'public.hr_mcp_check_item(text,jsonb)','execute') validator,
      has_function_privilege($1,'public.hr_mcp_purge_expired()','execute') purge,
      has_table_privilege($1,'public.hr_mcp_previews','select,insert,update,delete,truncate,references,trigger') draft,
      has_any_column_privilege($1,'public.hr_mcp_previews','select,insert,update,references') draft_columns`, [role,signature]);
    assert.deepEqual(acl, { dispatch: role === 'service_role', validator: false, purge:false, draft:false, draft_columns:false }, role);
    await assert.rejects(as(role, tx => tx.query('select items from public.hr_mcp_previews')), {code:'42501'});
    if (role !== 'service_role') await assert.rejects(call('employees.list',[{}],false,{role}), {code:'42501'});
  }
  await assert.rejects(as('service_role', tx => tx.query('select public.attendance_hr_roster($1,$2,true)',[site,'[]'])), {code:'42501'});
  assert.deepEqual(await call(), { results:[{rows:[{id:employee,employment_active:true,location_id:location,manager_id:null,needs_reassignment:false}]}] });
  const {rows:[table]} = await db.query(`select relrowsecurity,relpersistence from pg_class where oid='public.hr_mcp_previews'::regclass`);
  assert.deepEqual(table,{relrowsecurity:true,relpersistence:'u'});
});

test('trusted running interactive action is bound to the exact actor, site and instance', async () => {
  for (const key of ['site','actor','instance','action']) await assert.rejects(call('employees.list',[{}],false,{[key]:randomUUID()}));
  for (const [column, bad, good] of [
    ['trusted_user_action',false,true], ['log_type','agent_action','user_action'], ['site_id',randomUUID(),site],
    ['instance_id',randomUUID(),instance], ['user_id',randomUUID(),actor],
    ['details',{ ...trusted,status:'completed' },trusted], ['details',{status:'running'},trusted],
    ['details',{...trusted,lead_bulk_user_session:'true'},trusted], ['details',{...trusted,assistant_recovery:null},trusted],
    ...[{inFlight:false},{inFlightKind:'plan'},{respawnCount:1},{lease_token:randomUUID()},{conversationOnly:true},
      {execution:{...execution,catalogUserSession:false}}, {execution:{...execution,callerSource:'workflow'}},
      {execution:{...execution,executionMode:'plan'}}, {execution:{...execution,expectedResultsAmount:2}},
      {execution:{...execution,instanceNodeId:randomUUID()}}].map(patch =>
      ['details',{...trusted,assistant_recovery:{...recovery,...patch}},trusted]),
  ]) {
    await db.query(`update instance_logs set ${column}=$1 where id=$2`,[bad,action]);
    await assert.rejects(call(), {code:'42501'}, `accepted action with ${column}=${JSON.stringify(bad)}`);
    await db.query(`update instance_logs set ${column}=$1 where id=$2`,[good,action]);
  }
  await call(); // Control: all changes were independently rejected, not a broken fixture.
});

test('the installed session guard prevents client-forged and rewritten admissions, while allowing cancellation', async () => {
  const client = (sql,args) => as('authenticated',tx => tx.query(sql,args));
  await assert.rejects(client(`insert into instance_logs (id,site_id,user_id,instance_id,log_type,trusted_user_action,details,message)
    values ($1,$2,$3,$4,'user_action',true,$5,'client')`, [randomUUID(),site,actor,instance,trusted]), {code:'42501'});
  await assert.rejects(client('update instance_logs set message=$1 where id=$2',['different',action]), {code:'42501'});
  await assert.rejects(client("update instance_logs set details=details-'lead_bulk_user_session' where id=$1",[action]), {code:'42501'});
  await call();
  await client("update instance_logs set details=details || '{\"status\":\"cancelled\"}' where id=$1",[action]);
  await assert.rejects(call(),{code:'42501'});
  await assert.rejects(client('update instance_logs set details=$1 where id=$2',[trusted,action]),{code:'42501'});
});

test('live account, instance, membership, restrictions and owner-only payroll policy are rechecked', async () => {
  for (const [table, column, bad, good] of [
    ['auth.users','is_anonymous',true,false], ['auth.users','banned_until','2099-01-01',null], ['auth.users','deleted_at',instant,null],
    ['sites','archived_at',instant,null], ['remote_instances','is_archived',true,false], ['remote_instances','user_id',randomUUID(),actor],
    ['site_members','role','member','owner'], ['site_members','restricted',true,false],
    ['site_members','effective_access',false,true], ['site_members','effective_access',null,true],
  ]) {
    await db.query(`update ${table} set ${column}=$1`, [bad]);
    await assert.rejects(call(), {code:'42501'},`${table}.${column}=${bad}`);
    await db.query(`update ${table} set ${column}=$1`, [good]);
  }
  await db.exec("update site_members set role='admin'");
  await call();
  await assert.rejects(call('contracts.list'));
  await db.exec('delete from site_members; delete from site_ownership; update sites set user_id=gen_random_uuid()');
  await assert.rejects(call());
});

test('request claims and metadata are isolated inside dispatch and restored after success or failure', async () => {
  const prior = {sub:randomUUID(),role:'service_role',untrusted_marker:randomUUID()};
  await as('service_role', async tx => {
    const keys = ['request.jwt.claims','request.jwt.claim','request.jwt.claim.sub','request.jwt.claim.role','request.headers','request.cookies'];
    const values = [JSON.stringify(prior),JSON.stringify(prior),prior.sub,prior.role,JSON.stringify({marker:randomUUID()}),JSON.stringify({marker:randomUUID()})];
    for (const [i,key] of keys.entries()) await tx.query('select set_config($1,$2,true)',[key,values[i]]);
    const assertRestored = async () => {
      for (const [i,key] of keys.entries()) assert.equal((await tx.query('select current_setting($1) v',[key])).rows[0].v,values[i],key);
    };
    const response = await call('employees.list',[{}],false,{tx});
    assert.equal(response.results[0].rows[0].id,employee);
    await assertRestored();
    await tx.exec('savepoint before_failure');
    await assert.rejects(call('employees.list',[{search:privateText}],false,{tx}), {code:'22023'});
    await tx.exec('rollback to savepoint before_failure');
    await assertRestored();
  });
});

test('allowlisted canonical reads omit identity text, pay, branch names and correction narratives', async () => {
  assert.deepEqual(await call('contracts.list'), {results:[{page_count:1}]});
  assert.deepEqual(await call('attendance.open_shifts'), {results:[{has_more:false,rows:[{
    employee_id:employee, location_id:location, punch_id:punch, time_zone:'UTC', opened_at:instant.replace('Z','+00:00'),
  }]}]});
  const punchRecord = {id:punch, action:'in', recordedAt:instant,timeZone:'UTC'};
  assert.deepEqual(await call('attendance.employee_punches',[{employee_id:employee}]),
    {results:[{rows:Array(20).fill(punchRecord),has_more:true}]});
  const queueRecord = {id:correction,employeeId:employee,locationId:location,punchId:punch,action:'in',
    originalAt:instant,proposedAt:instant,requestedAt:instant,status:'pending',canReview:true};
  assert.deepEqual(await call('corrections.list',[{status:'pending',cursor:{requested_at:instant,id:correction}}]),
    {results:[{rows:Array(25).fill(queueRecord),has_more:true}]});
});

test('contract summaries count only this site and filtered page without exposing payroll rows', async () => {
  const other = randomUUID();
  await db.exec(`insert into attendance_private.pay_terms
    select '${site}',gen_random_uuid(),'${employee}','2000-01-01','2001-01-01',9999 from generate_series(1,53);
    insert into attendance_private.pay_calendars values ('${other}','UTC','USD');
    insert into public.attendance_employees values ('${other}','${employee}','${privateText}');
    insert into attendance_private.pay_terms values ('${other}',gen_random_uuid(),'${employee}','2000-01-01','2001-01-01',9999);`);
  for (const [status,offset,total] of [['all',0,50],['expired',50,3],['active',0,1],['upcoming',0,0]]) {
    assert.deepEqual(await call('contracts.list',[{status,offset}]),{results:[{page_count:total}]});
  }
});

test('the RPC validates operation, bounded batch, item types and nested keys without a tool schema', async () => {
  for (const [op,items,apply] of [
    ['attendance_create_manual_punch',[{}]], ['employees.list',{}], ['employees.list',[]], ['employees.list',Array(26).fill({})],
    ['employees.list',null], ['contracts.assign_template',null], ['employees.list',null,true],
    ['employees.list',[null]], ['employees.list',[{limit:'1'}]], ['employees.list',[{actor_id:actor}]],
    ['employees.list',[{offset:0},{offset:1}]], ['contracts.assign_template',[assignment,assignment]],
    ['corrections.list',[{cursor:{id:correction,requested_at:instant,site_id:site}}]], ['employees.list',[{}],true],
    ['corrections.review',[{decision:'approved', reason:privateText}]],
  ]) await assert.rejects(call(op,items,apply), {code:'22023'});
  assert.deepEqual(await effects(),[]);
});

test('punch history accepts one to five distinct employees, preserves input order and rejects repeated IDs across pages', async () => {
  const op = 'attendance.employee_punches';
  const filters = Array.from({length:6}, (_,offset) => ({employee_id:randomUUID(),offset}));
  for (let count=1; count<=5; count++) {
    const items = filters.slice(0,count);
    const {results} = await call(op,items);
    assert.deepEqual(results,items.map(({employee_id,offset}) => ({has_more:offset===0,
      rows:Array(Math.min(20,21-offset)).fill({id:employee_id,action:'in',recordedAt:instant,timeZone:'UTC'})})));
  }
  for (const bad of [[],filters,[filters[0],{employee_id:filters[0].employee_id.toUpperCase(),offset:1}]]) {
    await assert.rejects(call(op,bad),{code:'22023'});
  }
});

test('a correction batch cannot reuse a punch, request ID or review target, even when other fields differ', async () => {
  const req = {punch_id:punch,proposed_at:instant,reason:privateText,request_id:randomUUID()};
  const review = {correction_id:correction,decision:'approved',reason:privateText};
  for (const [op,bad] of [
    ['corrections.request',[req,{...req,punch_id:punch.toUpperCase(),request_id:randomUUID()}]],
    ['corrections.request',[req,{...req,punch_id:randomUUID(),request_id:req.request_id.toUpperCase()}]],
    ['corrections.review',[review,{...review,correction_id:correction.toUpperCase(),decision:'rejected'}]],
  ]) await assert.rejects(call(op,bad),{code:'22023'});
  assert.deepEqual((await db.query('select instance_id from hr_mcp_previews')).rows,[]);
  await preview('corrections.request',[req,{...req,punch_id:randomUUID(),request_id:randomUUID()}]);
  await preview('corrections.review',[review,{...review,correction_id:randomUUID()}]);
  assert.deepEqual(await effects(),[]);
});

async function preview(op,items) {
  const result = await call(op,items);
  assert.deepEqual(Object.keys(result).sort(),['confirmation_message','count']);
  assert.equal(result.count,items.length);
  const prefix = `Confirm HR ${op} (${items.length}): `;
  assert.ok(result.confirmation_message.startsWith(prefix));
  assert.match(result.confirmation_message.slice(prefix.length),/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
  return result.confirmation_message;
}
const assignment = {template_id:randomUUID(),employee_id:employee,starts:'2026-02-01',ends:null,rate:12.34,reason:privateText};

test('onboard locks a new direct hire to reviewed terms, rolls back both writes and consumes consent once',async()=>{
  const row={name:'Direct hire',email:`${randomUUID()}@example.invalid`,branch:null,template:'Reviewed',
    starts:'2027-01-01',ends:null,rate:15,reason:privateText};
  await db.query('insert into attendance_private.pay_templates values ($1,$2,$3)',[site,row.template,assignment.template_id]);
  const onboard=(id,items,role='service_role')=>as(role,async tx=>(await tx.query(dispatchSql.replace('hr_mcp_dispatch','hr_mcp_onboard'),
    [site,actor,instance,id,'contracts.onboard',items && JSON.stringify(items),items===null])).rows[0].result);
  await assert.rejects(onboard(action,[row],'authenticated'),{code:'42501'});
  await assert.rejects(onboard(action,[{...row,employee_id:employee}]),{code:'22023'});
  const preview=await onboard(action,[row]);
  assert.match(preview.confirmation_message,/^Confirm HR contracts\.onboard \(1\): /);
  assert.deepEqual(await effects(),[]);
  await assert.rejects(onboard(await addAction('yes'),null),{code:'42501'});
  const id=await addAction(preview.confirmation_message);
  await db.exec("update site_members set role='admin'");
  await assert.rejects(onboard(id,null),{code:'42501'});
  await db.exec("update site_members set role='owner'");
  await db.query('insert into fixture.fault values ($1)',[location]);
  await assert.rejects(onboard(id,null),{code:'22023'});
  assert.deepEqual(await effects(),[]);
  await db.exec('delete from fixture.fault');
  assert.deepEqual(await onboard(id,null),{results:[{outcome:'created'}]});
  const writes=await effects();
  assert.deepEqual(writes.map(v=>v.kind),['roster','contract']);
  assert.deepEqual(writes[1].args,[site,assignment.template_id,location,row.starts,null,row.rate,privateText]);
  await assert.rejects(onboard(id,null),{code:'42501'});
});

test('only a later protected confirmation can consume exact stored rows; apply accepts SQL NULL, never caller payloads', async () => {
  const op = 'contracts.assign_template', items = [assignment,{...assignment,employee_id:randomUUID()}];
  const apply = (id,rows = null) => call(op,rows,true,{action:id});
  const old = await addAction();
  const message = await preview(op,items);
  await db.query('update instance_logs set message=$1 where id in ($2,$3)',[message,action,old]);
  // Make the preview action newer than issuance to isolate the distinct-action
  // requirement from the independent action-time check (tested with `old`).
  await db.query('update instance_logs set created_at=clock_timestamp() where id=$1',[action]);
  await db.query("update instance_logs set created_at=created_at-interval '1 minute' where id=$1",[old]);
  await assert.rejects(apply(action),{code:'42501'});
  await assert.rejects(apply(old),{code:'42501'});
  await assert.rejects(apply(await addAction(`Please ${message}`)),{code:'42501'});
  const id = await addAction(message);
  await assert.rejects(apply(await addAction(message,{...trusted,lead_bulk_user_session:false})),{code:'42501'});
  await assert.rejects(call('corrections.review',null,true,{action:id}),{code:'42501'});
  const otherInstance = randomUUID(), otherAction = await addAction(message);
  await db.query('insert into remote_instances(id,site_id,user_id) values ($1,$2,$3)',[otherInstance,site,actor]);
  await db.query('update instance_logs set instance_id=$1 where id=$2',[otherInstance,otherAction]);
  await assert.rejects(call(op,null,true,{instance:otherInstance,action:otherAction}),{code:'42501'});
  for (const payload of [items,[...items].reverse(),[{...assignment,rate:100},items[1]],[],{},message]) {
    await assert.rejects(apply(id,payload),{code:'22023'});
  }
  await assert.rejects(as('service_role', tx => tx.query(dispatchSql,[site,actor,instance,id,op,'null',true])),{code:'22023'}); // JSON null
  await db.exec("update site_members set role='admin'");
  await assert.rejects(apply(id),{code:'42501'});
  await db.exec("update site_members set role='owner'");
  assert.deepEqual(await effects(),[]);
  assert.deepEqual(await apply(id),{results:items.map(() => ({contract_id:contract}))});
  assert.deepEqual((await db.query('select * from hr_mcp_previews')).rows,[]);
  await assert.rejects(apply(id),{code:'42501'});
  await assert.rejects(apply(await addAction(message)),{code:'42501'});
  assert.deepEqual(await effects(),items.map(row => ({kind:'contract',args:[site,row.template_id,row.employee_id,row.starts,row.ends,row.rate,row.reason]})));
});

test('a new preview replaces the prior challenge; old or expired confirmations do not mutate', async () => {
  const op = 'contracts.assign_template',items = [assignment];
  const prior = await preview(op,[{...assignment,rate:1111.11}]), latest = await preview(op,items);
  assert.notEqual(prior,latest);
  assert.deepEqual((await db.query('select items from hr_mcp_previews')).rows,[{items}]);
  await assert.rejects(call(op,null,true,{action:await addAction(prior)}),{code:'42501'});
  await db.exec("update hr_mcp_previews set issued_at=clock_timestamp()-interval '10 minutes 1 second'");
  await assert.rejects(call(op,null,true,{action:await addAction(latest)}),{code:'42501'});
  const {rows:[job]} = await db.query('select schedule,command from cron.job');
  assert.ok(['* * * * *','*/1 * * * *'].includes(job.schedule));
  await db.exec(job.command);
  assert.deepEqual((await db.query('select * from hr_mcp_previews')).rows,[]);
  await preview(op,items);
  await db.query('select public.hr_mcp_purge_expired()');
  assert.deepEqual((await db.query('select items from hr_mcp_previews')).rows,[{items}]);
  await db.query('delete from remote_instances where id=$1',[instance]);
  assert.deepEqual((await db.query('select * from hr_mcp_previews')).rows,[]);
  assert.deepEqual(await effects(),[]);
});

test('reassigning the conversation to an otherwise authorized owner or site does not transfer its pending draft', async () => {
  const op = 'contracts.assign_template';
  const message = await preview(op,[assignment]);
  const nextActor = randomUUID(), nextSite = randomUUID();
  await db.query('insert into auth.users(id) values ($1)',[nextActor]);
  await db.query('insert into sites(id,user_id) values ($1,$2)',[nextSite,actor]);
  for (const [s,a] of [[nextSite,actor],[site,nextActor]]) {
    await db.query('insert into site_members(site_id,user_id,role) values ($1,$2,\'owner\')',[s,a]);
    await db.query('update sites set user_id=$2 where id=$1',[s,a]);
    await db.query('update remote_instances set site_id=$1,user_id=$2 where id=$3',[s,a,instance]);
    const id = await addAction(message);
    await db.query('update instance_logs set site_id=$1,user_id=$2 where id=$3',[s,a,id]);
    await assert.rejects(call(op,null,true,{site:s,actor:a,action:id}),{code:'42501'});
  }
  assert.deepEqual(await effects(),[]);
  assert.deepEqual((await db.query('select items from hr_mcp_previews')).rows,[{items:[assignment]}]);
});

test('failure on the second canonical write restores both first write and receipt, without exposing canonical diagnostics', async () => {
  const op = 'contracts.assign_template', badEmployee = randomUUID(), items = [assignment,{...assignment,employee_id:badEmployee}];
  const id = await addAction(await preview(op,items));
  const apply = () => call(op,null,true,{action:id});
  await db.query('insert into fixture.fault values ($1)',[badEmployee]);
  await assert.rejects(apply(), err => {
    assert.equal(err.code,'22023');
    for (const field of ['message','detail','hint','where']) assert.ok(!String(err[field]).includes(privateText),field);
    return true;
  });
  assert.deepEqual(await effects(),[]);
  assert.deepEqual((await db.query('select items from hr_mcp_previews')).rows,[{items}]);
  await db.exec('delete from fixture.fault');
  assert.deepEqual(await apply(),{results:[{contract_id:contract},{contract_id:contract}]});
  assert.equal((await effects()).length,2);
  await assert.rejects(apply(),{code:'42501'});
});

test('roster classification and import receive the entire batch; a non-importable outcome rolls it back', async () => {
  const row = {name:privateText,email:`${randomUUID()}@example.invalid`,branch:null};
  const other = {name:`Employee ${randomUUID()}`,email:null,branch:location};
  const mixed = [row,other];
  assert.deepEqual(await call('employees.roster_preflight',mixed),{results:[{outcome:'new'},{outcome:'missing_email'}]});
  const op = 'employees.roster_import';
  const mixedId = await addAction(await preview(op,mixed));
  await assert.rejects(call(op,null,true,{action:mixedId}),{code:'40001'});
  assert.deepEqual(await effects(),[]);
  const ok = [row,{...other,email:`${randomUUID()}@example.invalid`}];
  const id = await addAction(await preview(op,ok));
  assert.deepEqual(await call(op,null,true,{action:id}),{results:[{outcome:'created'},{outcome:'created'}]});
  assert.deepEqual(await effects(),[{kind:'roster',args:ok}]);
});

test('correction mutations call the distinct canonical request/review functions and reveal only id and status', async () => {
  const req = {request_id:randomUUID(), punch_id:punch,proposed_at:instant,reason:privateText};
  const review = {correction_id:correction,decision:'approved',reason:privateText};
  for (const [op,row,status] of [['corrections.request',req,'pending'],['corrections.review',review,'pending_adjustment']]) {
    const id = await addAction(await preview(op,[row]));
    assert.deepEqual(await call(op,null,true,{action:id}),{results:[{id:correction,status}]});
  }
  assert.deepEqual(await effects(),[
    {kind:'request',args:[site,punch,instant.replace('Z','+00:00'),privateText,req.request_id]},
    {kind:'review',args:[site,correction,'approved',privateText]},
  ]);
});

test('independent socket sessions overlap compatible reads but cannot consume the same draft twice', async () => {
  await withSocketPostgres(async ({sql,asyncSql,whileHolding}) => {
    await install(sql);
    const statement = (op,items,apply=false,logId=action) => `set role service_role;
      select public.hr_mcp_dispatch('${site}','${actor}','${instance}','${logId}',
        '${op}',${items===null?'NULL':`'${JSON.stringify(items)}'::jsonb`},${apply});`;
    sql(`${seed}
      insert into instance_logs (id,site_id,user_id,instance_id,log_type,trusted_user_action,details,message)
      values ('${action}','${site}','${actor}','${instance}','user_action',true,'${JSON.stringify(trusted)}','Read HR');`);

    await whileHolding(statement('employees.list',[{}]), () => {
      // Same protected actor, member, site, instance AND action. The first
      // backend has returned from dispatch but still holds all its xact locks.
      for (const [op,items] of [
        ['employees.list',[{}]],['contracts.list',[{}]],['attendance.open_shifts',[{}]],
        ['attendance.employee_punches',[{employee_id:employee}]],['corrections.list',[{}]],
        ['employees.roster_preflight',[{name:privateText,email:null,branch:null}]],
      ]) {
        const response = JSON.parse(sql(`set statement_timeout='2s'; ${statement(op,items)}`));
        assert.equal(response.results.length,1,op);
      }
      // Compatible readers must not mean unlocked authorization. The canonical
      // branch restriction mutators lock sites FOR UPDATE before changing scope.
      for (const table of ['sites','site_members']) {
        assert.throws(() => sql(`select id from public.${table} for update nowait;`),/could not obtain lock on row/);
      }
    });
    // The full payroll dossier RPC takes an exclusive site lock even for a
    // read. The assistant's narrower summary must not inherit that lock.
    await whileHolding(statement('contracts.list',[{}]), () => {
      assert.deepEqual(JSON.parse(sql(`set statement_timeout='2s'; ${statement('contracts.list',[{}])}`)),
        {results:[{page_count:1}]});
    });

    const op = 'contracts.assign_template', confirmation = randomUUID();
    const {confirmation_message} = JSON.parse(sql(statement(op,[assignment])));
    sql(`insert into instance_logs(id,site_id,user_id,instance_id,log_type,trusted_user_action,details,message)
      values ('${confirmation}','${site}','${actor}','${instance}','user_action',true,'${JSON.stringify(trusted)}',
        '${confirmation_message.replaceAll("'","''")}');`);
    const consume = statement(op,null,true,confirmation);
    let contender;
    await whileHolding(consume,async () => {
      contender = assert.rejects(asyncSql(`set application_name='hr_second_apply'; ${consume}`),/HR access or confirmation denied/);
      contender.catch(() => {}); // assertion is awaited after holder commits
      const deadline = Date.now()+3_000;
      while (sql("select exists(select from pg_stat_activity where application_name='hr_second_apply' and cardinality(pg_blocking_pids(pid))>0)") !== 't') {
        assert.ok(Date.now()<deadline,'second apply never reached a lock held by the first');
        await delay(20);
      }
    },{commit:true});
    await contender;
    assert.equal(sql("select count(*) from fixture.effects where kind='contract'"),'1');
    assert.equal(sql('select count(*) from hr_mcp_previews'),'0');
  });
});