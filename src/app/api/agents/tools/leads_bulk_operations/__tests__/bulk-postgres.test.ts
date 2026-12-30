import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ExcelJS from 'exceljs';
import { readSpreadsheet } from '../../read_document/readers';
import { leadBulkOperationsTool } from '../assistantProtocol';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { freshPostgres, postgresBinDirectory } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{rpc:jest.fn()}}));

const migration = '20261120233000_assistant_lead_bulk_operations.sql';
const assignmentMigration = '20261123120000_assistant_lead_bulk_team_assignment.sql';
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const site = randomUUID(), otherSite = randomUUID(), instance = randomUUID(), otherInstance = randomUUID();
const owner = randomUUID(), member = randomUUID(), memberId = randomUUID();
const a = randomUUID(), b = randomUUID(), foreign = randomUUID();
const ownerAction = randomUUID(), memberAction = randomUUID(), otherAction = randomUUID(), keyAction = randomUUID();
let db: ReturnType<typeof freshPostgres>;
let scope = { site, instance, user: owner, action: ownerAction };
const targets = { lead_ids: [a, b] };

function userAction(id: string, { user = owner, at = instance, siteId = site,
  admitted = true, message = 'Synthetic user message' } = {}) {
  return `INSERT INTO instance_logs VALUES(${[id, at, siteId, user, 'user_action', message].map(quote).join(',')},
    ${quote(JSON.stringify({ status: 'running', ...(admitted ? { lead_bulk_user_session: true } : {}) }))},true,clock_timestamp());`;
}
function sql(operation: string, payload: unknown, preview?: string, expected = 2) {
  return `SELECT public.assistant_leads_bulk(${[scope.site, scope.user, scope.instance, scope.action, operation, JSON.stringify(payload)].map(quote).join(',')},
    ${preview ? quote(preview) : 'null'},${preview ? expected : 'null'});`;
}
const service = (statement: string) => `SET ROLE service_role; ${statement}`;
const call = (...args: Parameters<typeof sql>) => JSON.parse(db.query(service(sql(...args))).split('\n').at(-1)!);
const count = (table = 'leads') => Number(db.query(`SELECT count(*) FROM ${table};`));

function pgClient(statement: string, finish = true) {
  const socket = db.query('SHOW unix_socket_directories;');
  const child = spawn(join(postgresBinDirectory(), 'psql'),
    ['-XqAt', '-h', socket, '-p', db.query('SHOW port;'), '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
    { env: { NODE_ENV: 'test', PATH: process.env.PATH, HOME: socket, LC_ALL: 'C' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = '';
  child.stdout.on('data', value => { output += value; });
  child.stderr.on('data', value => { errors += value; });
  child.stdin.on('error', () => {});
  const done = new Promise<string>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(errors || `psql exited with ${code}`)));
  });
  void done.catch(() => {});
  child.stdin.write(`SET statement_timeout='10s';\n${statement}\n`);
  if (finish) child.stdin.end();
  return { child, done, output: () => output };
}

async function waitFor(predicate: () => boolean) {
  const deadline = Date.now() + 4_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Expected a database lock wait');
    await delay(20);
  }
}

async function raceWithCommittedChange(first: string, second: string) {
  const holder = pgClient(`BEGIN;\n${first}\n\\echo TRANSACTION_HELD`, false);
  const label = `lead_bulk_${randomUUID()}`;
  let contender: ReturnType<typeof pgClient> | undefined;
  try {
    await waitFor(() => holder.output().includes('TRANSACTION_HELD'));
    contender = pgClient(`SET application_name=${quote(label)};\n${second}`);
    await waitFor(() => db.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name=${quote(label)} AND wait_event_type='Lock');`) === 't');
    holder.child.stdin.end('COMMIT;\n');
    const [outputA, outputB] = await Promise.all([holder.done, contender.done]);
    return [outputA, JSON.parse(outputB)];
  } finally {
    if (!holder.child.stdin.writableEnded) holder.child.stdin.end('ROLLBACK;\n');
    await Promise.allSettled([holder.done, ...(contender ? [contender.done] : [])]);
  }
}

beforeAll(() => {
  db = freshPostgres();
  db.query(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE sites(id uuid PRIMARY KEY, user_id uuid NOT NULL, archived_at timestamptz);
    CREATE TABLE remote_instances(id uuid PRIMARY KEY, site_id uuid NOT NULL, is_archived boolean);
    CREATE TABLE instance_logs(id uuid PRIMARY KEY, instance_id uuid NOT NULL, site_id uuid NOT NULL, user_id uuid,
      log_type text NOT NULL, message text NOT NULL, details jsonb, trusted_user_action boolean NOT NULL,
      created_at timestamptz NOT NULL);
    GRANT SELECT,INSERT,UPDATE ON instance_logs TO authenticated;
    CREATE TABLE site_members(id uuid PRIMARY KEY, site_id uuid NOT NULL, user_id uuid NOT NULL, role text NOT NULL,
      status text, blocked_screens text[] DEFAULT '{}', restrict_to_assigned_only boolean, licensed boolean NOT NULL,
      UNIQUE(site_id,user_id), UNIQUE(site_id,id));
    CREATE TABLE site_ownership(site_id uuid NOT NULL, user_id uuid NOT NULL, PRIMARY KEY(site_id,user_id));
    CREATE TABLE site_member_location_restrictions(site_id uuid NOT NULL, site_member_id uuid NOT NULL,
      FOREIGN KEY(site_id,site_member_id) REFERENCES site_members(site_id,id));
    CREATE FUNCTION site_member_has_effective_license(p_member_id uuid) RETURNS boolean LANGUAGE sql STABLE AS
      $$ SELECT licensed FROM public.site_members WHERE id=p_member_id $$;
    CREATE FUNCTION site_user_has_effective_access(p_site_id uuid,p_user_id uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT EXISTS (SELECT 1 FROM public.sites s WHERE s.id=p_site_id AND s.archived_at IS NULL AND (s.user_id=p_user_id OR
        EXISTS (SELECT 1 FROM public.site_members m WHERE m.site_id=s.id AND m.user_id=p_user_id AND m.status='active' AND m.licensed)))
    $$;
    CREATE TABLE leads(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), site_id uuid NOT NULL, user_id uuid NOT NULL,
      assignee_id uuid, name text, email text, phone text, company jsonb DEFAULT '{}', "position" text, notes text, origin text,
      status text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(site_id,name,email));
    CREATE TABLE lead_links(lead_id uuid REFERENCES leads(id) ON DELETE RESTRICT);
    CREATE TABLE lead_events(operation text, lead_id uuid);
    CREATE FUNCTION record_lead_event() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO public.lead_events VALUES (TG_OP, coalesce(NEW.id, OLD.id)); RETURN NULL; END $$;
    CREATE TRIGGER record_lead_event AFTER INSERT OR UPDATE OR DELETE ON leads FOR EACH ROW EXECUTE FUNCTION record_lead_event();
  `);
  db.migrate(migration);
  db.migrate(assignmentMigration);
  db.migrate('20261123180000_assistant_lead_bulk_jobs.sql');
  db.migrate('20261123181000_assistant_lead_bulk_selection_index.sql');
  db.migrate('20261123181100_assistant_lead_bulk_selection_review.sql');
  db.migrate('20261229031000_review_turn.sql');
  db.migrate('20261229031300_lead_intent.sql');
  const scheduler=readFileSync(join(process.cwd(),'supabase/migrations/20261014030000_agent_driven_requirement_cron.sql'),'utf8');
  const definition=(name:string)=>{
    const start=scheduler.indexOf(`CREATE FUNCTION public.${name}(`);
    if(start<0) throw Error('Scheduler definition missing');
    return scheduler.slice(start,scheduler.indexOf('$$;',start)+3);
  };
  db.query(`CREATE TABLE requirements(id uuid,site_id uuid,user_id uuid,cron_lock_run_id text,metadata jsonb,
      cron_lock_active boolean,cron_lock_expires_at timestamptz,status text,source text DEFAULT 'directory');
    CREATE TABLE harness_requirement_runs(requirement_id uuid,site_id uuid,session_id uuid,generation integer);
    CREATE TABLE harness_sessions(id uuid,site_id uuid,user_id uuid,lease_owner text,lease_expires_at timestamptz,snapshot jsonb);
    CREATE TABLE instance_plans(site_id uuid,instance_id uuid,status text,metadata jsonb);
    ALTER TABLE remote_instances ADD COLUMN user_id uuid DEFAULT '${owner}', ADD COLUMN created_by uuid DEFAULT '${member}',
      ADD COLUMN status text DEFAULT 'running';
    GRANT authenticated TO service_role;
    CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO authenticated;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$SELECT current_setting('request.jwt.claims')::jsonb$$;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT (auth.jwt()->>'sub')::uuid$$;
    ALTER TABLE remote_instances ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON remote_instances TO service_role,authenticated;
    GRANT SELECT ON requirements TO service_role;
    CREATE POLICY service ON remote_instances FOR SELECT TO service_role USING(true);
    CREATE POLICY shared ON remote_instances FOR SELECT TO authenticated USING(created_by=auth.uid() AND current_setting('fixture.denied',true) IS NULL);
    CREATE FUNCTION instance_row_access(uuid,uuid,uuid) RETURNS boolean LANGUAGE sql AS $$SELECT $3=auth.uid()$$;
    CREATE FUNCTION user_can(uuid,text) RETURNS boolean LANGUAGE sql AS $$SELECT $1='${site}' AND $2='insert'$$;
    CREATE FUNCTION read_workspace_screen_scope(uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT jsonb_build_object(
      'site_id',$1,'actor_id',auth.uid(),'role','collaborator','location_restricted',false,'blocked_screens','[]'::jsonb)$$;
    CREATE FUNCTION procurement_workflow_instance_can_read(uuid,uuid,uuid) RETURNS boolean LANGUAGE sql AS $$
      SELECT ($1,$2,$3)=('${site}'::uuid,'${instance}'::uuid,'${member}'::uuid)$$;
    ${definition('agent_requirement_runner_allowed')}
    ${definition('assert_agent_requirement_run')}`);
  db.migrate('20261229031600_requirement_runner_actor.sql');
  db.migrate('20261229031700_business_lead_batches.sql');
  db.migrate('20261230012100_qualify_lead_batch_session.sql');
}, 30000);

beforeEach(() => {
  scope = { site, instance, user: owner, action: ownerAction };
  db.query(`TRUNCATE requirements,harness_requirement_runs,harness_sessions,assistant_lead_bulk_job_items, assistant_lead_bulk_job_batches, assistant_lead_bulk_jobs,
    assistant_lead_bulk_previews, lead_links, leads, lead_events, instance_logs,
    site_member_location_restrictions, site_members, site_ownership, remote_instances, sites;
    INSERT INTO sites VALUES('${site}','${owner}'),('${otherSite}','${member}');
    INSERT INTO remote_instances VALUES('${instance}','${site}',false),('${otherInstance}','${site}',false);
    INSERT INTO site_members VALUES('${memberId}','${site}','${member}','collaborator','active','{}',true,true);
    INSERT INTO leads(id,site_id,user_id,assignee_id,name,status) VALUES
      ('${a}','${site}','${owner}',null,'Lead A','new'),
      ('${b}','${site}','${owner}','${member}','Lead B','new'),
      ('${foreign}','${otherSite}','${member}',null,'Lead C','new');
    ${userAction(memberAction, { user: member })}
    ${userAction(otherAction, { at: otherInstance })} ${userAction(keyAction, { admitted: false })} ${userAction(ownerAction)}`);
});
afterAll(() => db?.stop());

function scheduled(user=member) {
  const req=randomUUID(),session=randomUUID(),lease=randomUUID(),worker=randomUUID();
  const pending={call:{name:'tools',id:randomUUID()}};
  db.query(`UPDATE instance_logs SET details=details || '{"status":"completed"}';
    INSERT INTO requirements(id,site_id,user_id,cron_lock_run_id,metadata,cron_lock_active,cron_lock_expires_at,status)
    VALUES('${req}','${site}','${user}','${worker}',
    '{"runner_instance_id":"${instance}","requirement_execution_generation":2}',true,now()+interval '5 minutes','in-progress');
    INSERT INTO harness_requirement_runs VALUES('${req}','${site}','${session}',2);
    INSERT INTO harness_sessions VALUES('${session}','${site}','${user}','${lease}',now()+interval '5 minutes',
      ${quote(JSON.stringify({request:{requirementId:req},status:'running',pending}))});`);
  const query=(op:string,body:object,preview?:string,n=1)=>{
    const args=JSON.stringify({action:'call',name:'leads_bulk_operations',args:JSON.stringify({action:op,...body,
      ...(preview?{dry_run:false,preview_id:preview,expected_count:n}:{})})});
    db.query(`UPDATE harness_sessions SET snapshot=jsonb_set(snapshot,'{pending,call,arguments}',to_jsonb(${quote(args)}::text));`);
    return `SELECT public.requirement_leads_bulk(
    '${site}','${user}','${instance}','${req}','${session}','${worker}',2,'${lease}',${quote(op)},${quote(JSON.stringify(body))},
    ${preview?quote(preview):'null'},${preview?n:'null'});`;
  };
  const run=(...args:Parameters<typeof query>)=>JSON.parse(db.query(service(query(...args))).split('\n').at(-1)!);
  return {run,query,session,lease,worker,req};
}

it('previews five drafts with requirements.source present and binds only the claimed session', () => {
  const f = scheduled();
  const payload = { leads: Array.from({ length: 5 }, (_, index) => ({
    name: `Student ${index}`, email: `student${index}@example.test`, status: 'new',
  })) };
  const before = count();
  const preview = f.run('create', payload);
  expect(preview).toMatchObject({ success: true, dry_run: true, matched_count: 5, affected_count: 0,
    preview_id: expect.any(String), missing_lead_ids: [] });
  expect(db.query(`SELECT action_id FROM assistant_lead_bulk_previews WHERE id=${quote(preview.preview_id)}`)).toBe(f.session);
  expect(f.run('create', payload).preview_id).toBe(preview.preview_id);
  expect(count()).toBe(before);
});

it('reads a synthetic workbook and recovers after a partial import without duplicating a reviewed batch',async()=>{
  const f=scheduled();
  const workbook=new ExcelJS.Workbook();
  for(const title of ['Students','Alumni']) {
    const sheet=workbook.addWorksheet(title);
    sheet.addRow(['name','email']);
    for(let n=0;n<3;n++) sheet.addRow([`${title} ${n}`,`${title}${n}@example.test`]);
  }
  const parsed=await readSpreadsheet(Buffer.from(await workbook.xlsx.writeBuffer()),{});
  const batches=parsed.sections.map(sheet=>sheet.tables![0].rows.slice(1).map(([name,email])=>({name,email})));
  const tool=leadBulkOperationsTool({run:{siteId:site,userId:member,instanceId:instance,sessionId:f.session,
    requirementId:f.req,runId:f.worker,executionGeneration:2},lease:f.lease,assertActive:async()=>{}});
  (supabaseAdmin.rpc as jest.Mock).mockImplementation((name:string,p)=>({abortSignal:async()=>{
    if(name!=='requirement_leads_bulk') throw Error('Unexpected RPC');
    return {data:f.run(p.p_operation,p.p_payload,p.p_preview_id,p.p_expected_count)};
  }}));
  const preview=async(leads:unknown[])=>{
    const input={action:'create',leads};
    const result:any=await tool.execute(input);
    expect(result).toMatchObject({success:true,matched_count:leads.length});
    return {...input,dry_run:false,preview_id:result.preview_id,expected_count:leads.length};
  };
  const students=await preview(batches[0]);
  const confirmed=await tool.execute(students);
  expect(confirmed).toMatchObject({success:true,replayed:false,affected_count:3});
  const conflict=await preview([...batches[1],{name:'Other name',email:'STUDENTS0@example.test'}]);
  expect(await tool.execute(conflict)).toMatchObject({success:false,executed:false,code:'LEAD_BULK_CONTACT_CONFLICT',rows:[4]});
  expect(count()).toBe(6);
  const alumni=await preview(batches[1]);
  db.query(`UPDATE site_members SET licensed=false;`);
  expect(await tool.execute(alumni)).toMatchObject({success:false,executed:false,code:'LEAD_BULK_ACCESS_DENIED'});
  expect(count()).toBe(6);
  db.query(`UPDATE site_members SET licensed=true;`);
  expect(await tool.execute(students)).toEqual({...confirmed,replayed:true});
  expect(await tool.execute(alumni)).toMatchObject({success:true,replayed:false,affected_count:3});
  expect(count()).toBe(9);
  expect(count('lead_events')).toBe(9);
});

it('stops ambiguous family phone matches without returning CRM rows or silently dropping students',()=>{
  const f=scheduled();
  const payload={leads:[{name:'One',phone:'+1 (202) 555-0101',status:'new'},{name:'Two',phone:'12025550101',status:'new'}]};
  const preview=f.run('create',payload);
  expect(f.run('create',payload,preview.preview_id,2)).toEqual({success:false,code:'contact_conflict',rows:[1,2]});
  expect(count()).toBe(3);
});

it('executes 51 drafts in consecutive batches with one receipt per batch across worker handoff',()=>{
  const f=scheduled();
  const leads=Array.from({length:51},(_,i)=>({name:`Contact ${i}`,email:`contact${i}@example.test`,status:'new'}));
  for(const rows of [leads.slice(0,50),leads.slice(50)]) {
    const payload={leads:rows};
    const preview=f.run('create',payload);
    expect(preview).toMatchObject({matched_count:rows.length,affected_count:0});
    const apply=f.query('create',payload,preview.preview_id,rows.length);
    const receipt=JSON.parse(db.query(service(apply)).split('\n').at(-1)!);
    expect(receipt).toMatchObject({success:true,affected_count:rows.length,replayed:false});
    expect(f.run('create',payload).preview_id).toBe(preview.preview_id);
    f.query('create',payload,preview.preview_id,rows.length);
    const replacement=randomUUID();
    db.query(`UPDATE requirements SET cron_lock_run_id='${replacement}';`);
    expect(db.result(service(apply)).stderr).toContain('42501');
    expect(JSON.parse(db.query(service(apply.replace(f.worker,replacement))).split('\n').at(-1)!)).toEqual({...receipt,replayed:true});
    db.query(`UPDATE requirements SET cron_lock_run_id='${f.worker}';`);
  }
  expect(count()).toBe(54);
  expect(db.query(`SELECT count(*) FROM leads WHERE user_id='${member}' AND site_id='${site}'`)).toBe('51');
  expect(count('assistant_lead_bulk_previews')).toBe(2);
});

it('keeps chat and objective previews separate and denies stale leases, grants, rows and human-only commands',()=>{
  scope={...scope,user:member,action:memberAction};
  const body={lead_ids:[b],status:'qualified'};
  const chat=call('change_status',body);
  const f=scheduled(),p=f.run('change_status',body);
  expect(p.preview_id).toBeDefined();
  expect(db.query(`BEGIN; UPDATE instance_logs SET details=details || '{"status":"running"}' WHERE id='${memberAction}';
    ${service(sql('change_status',body,p.preview_id,1))} ROLLBACK;`)).toContain('invalid_preview');
  expect(f.run('change_status',body,chat.preview_id)).toEqual({success:false,code:'invalid_preview'});
  expect(f.run('assign_to_me',targets)).toMatchObject({missing_lead_ids:[a],matched_count:1});
  const apply=f.query('change_status',body,p.preview_id);
  expect(db.query(service(apply.replace(f.lease,randomUUID())))).toContain('access_denied');
  for (const value of [f.req,f.session,site,instance,member]) {
    expect(db.result(service(apply.replace(value,randomUUID()))).stderr).toContain('42501');
  }
  for(const q of [f.query('delete',targets),f.query('job_submit',{}),f.query('create',{approved:true}),`SET fixture.denied='true'; ${apply}`]) {
    expect(db.result(service(q)).stderr).toContain('42501');
  }
  expect(db.result(`SET ROLE authenticated; ${apply}`).stderr).toContain('42501');
  expect(db.result(service('SELECT * FROM assistant_business_private.dispatch;')).stderr).toContain('42501');
  expect(db.query(service(apply))).toContain('access_denied'); // checkpoint now belongs to another call
  f.query('change_status',body,p.preview_id);
  db.query(`UPDATE site_members SET blocked_screens=ARRAY['leads'];`);
  expect(f.run('change_status',body,p.preview_id)).toMatchObject({code:'access_denied'});
  db.query(`UPDATE site_members SET blocked_screens='{}';`);
  expect(f.run('change_status',body,p.preview_id)).toMatchObject({affected_count:1,replayed:false});
  expect(f.run('change_status',body,p.preview_id)).toMatchObject({affected_count:1,replayed:true});
  expect(count('lead_events')).toBe(4);
});

function jobSql(command: string, data: unknown = {}, id?: string) {
  return `SELECT assistant_lead_job_command(${[scope.site, scope.user, scope.instance, scope.action, command].map(quote).join(',')},
    ${id ? quote(id) : 'NULL'}, ${quote(JSON.stringify(data))});`;
}
const job = (...args: Parameters<typeof jobSql>) => JSON.parse(db.query(service(jobSql(...args))).split('\n').at(-1)!);
const tick = () => JSON.parse(db.query(service('SELECT assistant_lead_job_tick();')).split('\n').at(-1)!);
const selectTick = () => JSON.parse(db.query(service('SELECT assistant_lead_job_select_tick();')).split('\n').at(-1)!);

it('stages 1,001 matching leads with one filtered request, freezes membership, and applies only that selection', () => {
  db.query(`INSERT INTO leads (site_id,user_id,name,status) SELECT '${site}','${owner}','Scanned '||i,'contacted' FROM generate_series(1,1001) i;`);
  const args = { operation: 'change_status', status: 'qualified', selection_filter: { status: 'contacted' } };
  const { job_id: id } = job('job_select', args);
  expect(job('job_select', args)).toMatchObject({ job_id: id, state: 'selecting' });
  expect(job('job_select', { ...args, selection_filter: { all: true } })).toMatchObject({ code: 'invalid_job_state' });
  expect(job('job_open', { operation: 'change_status', status: 'qualified' })).toMatchObject({ code: 'invalid_job_state' });
  expect(selectTick()).toMatchObject({ outcome: 'staged' });
  expect(job('job_seal', { expected_count: 49 }, id)).toMatchObject({ code: 'invalid_job_state' });
  expect(job('job_add', { batch_number: 2, lead_ids: [a] }, id)).toMatchObject({ code: 'invalid_job_state' });
  for (let i = 0; i < 20; i++) expect(selectTick()).toMatchObject({ outcome: 'staged' });
  expect(selectTick()).toMatchObject({ processed: false });
  expect(tick()).toMatchObject({ processed: false });
  expect(job('job_status', {}, id)).toMatchObject({ state: 'draft', total_count: 1001 });
  expect(job('job_seal', { expected_count: 1001 }, id)).toMatchObject({ state: 'review' });
  db.query(`UPDATE leads SET status='contacted' WHERE id='${a}';`);
  expect(job('job_submit', { expected_count: 1001 }, id)).toMatchObject({ state: 'queued' });
  const { batch_count: batches } = job('job_status', {}, id);
  for (let i = 0; i < batches; i++) expect(tick()).toMatchObject({ outcome: 'applied' });
  expect(tick()).toMatchObject({ processed: false });
  expect(job('job_status', {}, id)).toMatchObject({ state: 'completed', affected_count: 1001 });
  expect(db.query(`SELECT status FROM leads WHERE id='${a}';`)).toBe('contacted');
});

it('paginates a sealed delete preview, marks changed leads, and still requires a separate chat confirmation', () => {
  const { job_id: id } = job('job_open', { operation: 'delete' });
  job('job_add', { batch_number: 1, lead_ids: [a] }, id);
  job('job_add', { batch_number: 2, lead_ids: [b] }, id);
  expect(job('job_preview', { batch_number: 1 }, id)).toMatchObject({ code: 'invalid_job_state' });
  job('job_seal', { expected_count: 2 }, id);
  expect(job('job_preview', { batch_number: 1 }, id)).toMatchObject({ batch_number: 1, next_batch_number: 2,
    preview_items: [{ id: a, name: 'Lead A', status: 'new' }] });
  db.query(`UPDATE leads SET name='Unreviewed edit' WHERE id='${b}';`);
  expect(job('job_preview', { batch_number: 2 }, id)).toMatchObject({ batch_number: 2, next_batch_number: null, preview_items: [{ id: b, changed: true }] });
  expect(job('job_submit', { expected_count: 2 }, id)).toMatchObject({ code: 'confirmation_required' });
  scope = { ...scope, user: member, action: memberAction };
  expect(job('job_preview', { batch_number: 1 }, id)).toMatchObject({ code: 'access_denied' });
  expect(db.result('SET ROLE authenticated; SELECT assistant_lead_job_select_tick();').stderr).toContain('42501');
  expect(db.result(service(`SELECT assistant_lead_job_command_base('${site}','${owner}','${instance}','${ownerAction}','job_status','${id}','{}');`)).stderr).toContain('42501');
});

it('stages 1,001 leads without writing, then commits each batch exactly once after the chat ends', () => {
  const { job_id: id } = job('job_open', { operation: 'create' });
  expect(job('job_open', { operation: 'create' })).toMatchObject({ job_id: id });
  for (let i = 1; i <= 21; i++) {
    const data = { batch_number: i, leads: Array.from({ length: i === 21 ? 1 : 50 }, (_, n) => ({
      name: `Lead ${i}-${n}`, email: `lead-${i}-${n}@example.test`, status: 'new',
    })) };
    expect(job('job_add', data, id)).toMatchObject({ success: true, batch_count: i });
    if (i === 1) expect(job('job_add', data, id)).toMatchObject({ replayed: true, total_count: 50 });
  }
  expect(job('job_seal', { expected_count: 1_000 }, id)).toMatchObject({ code: 'invalid_job_state' });
  expect(job('job_seal', { expected_count: 1_001 }, id)).toMatchObject({ state: 'review' });
  expect(tick()).toMatchObject({ processed: false });
  expect(count()).toBe(3);
  expect(job('job_submit', { expected_count: 1_001 }, id)).toMatchObject({ state: 'queued', affected_count: 0 });
  db.query(`UPDATE instance_logs SET details=details || '{"status":"completed"}' WHERE id='${ownerAction}';`);
  expect(tick()).toMatchObject({ outcome: 'applied' });
  expect(count()).toBe(53);
  for (let i = 0; i < 20; i++) expect(tick()).toMatchObject({ outcome: 'applied' });
  expect(tick()).toMatchObject({ processed: false });
  expect(count()).toBe(1_004);
  scope.action = randomUUID();
  db.query(userAction(scope.action));
  expect(job('job_submit', { expected_count: 1_001 }, id)).toMatchObject({ state: 'completed', affected_count: 1_001, remaining_count: 0 });
  expect(count('assistant_lead_bulk_job_items')).toBe(0);
});

it('rejects missing and duplicate IDs without altering the manifest; a stale later batch stops the job', () => {
  const { job_id: id } = job('job_open', { operation: 'change_status', status: 'qualified' });
  expect(job('job_add', { batch_number: 1, lead_ids: [a, foreign] }, id)).toMatchObject({ code: 'missing_leads', missing_lead_ids: [foreign] });
  expect(job('job_add', { batch_number: 1, lead_ids: [a] }, id)).toMatchObject({ state: 'draft', total_count: 1 });
  expect(job('job_add', { batch_number: 2, lead_ids: [a, b] }, id)).toMatchObject({ code: 'duplicate_leads', duplicate_lead_ids: [a] });
  expect(job('job_add', { batch_number: 2, lead_ids: [b] }, id)).toMatchObject({ total_count: 2 });
  job('job_seal', { expected_count: 2 }, id);
  job('job_submit', { expected_count: 2 }, id);
  expect(tick()).toMatchObject({ outcome: 'applied' });
  db.query(`UPDATE leads SET name='Changed after review' WHERE id='${b}';`);
  expect(tick()).toMatchObject({ outcome: 'failed' });
  expect(job('job_status', {}, id)).toMatchObject({ state: 'failed', error_code: 'selection_changed', failed_batch: 2,
    affected_count: 1, remaining_count: 1 });
  expect(db.query(`SELECT status FROM leads WHERE id='${a}';`)).toBe('qualified');
  expect(db.query(`SELECT status FROM leads WHERE id='${b}';`)).toBe('new');
});

it('requires explicit deletion approval after review and stops on live permission revocation', () => {
  const { job_id: id } = job('job_open', { operation: 'delete' });
  job('job_add', { batch_number: 1, lead_ids: [a] }, id);
  const review = job('job_seal', { expected_count: 1 }, id);
  expect(review.requires_confirmation).toBe(true);
  job('job_preview', { batch_number: 1 }, id);
  expect(job('job_submit', { expected_count: 1 }, id)).toMatchObject({ code: 'confirmation_required' });
  expect(db.result(`SET ROLE authenticated; ${jobSql('job_status', {}, id)}`).stderr).toContain('42501');
  expect(db.result('SET ROLE authenticated; SELECT assistant_lead_job_tick();').stderr).toContain('42501');
  scope.action = otherAction;
  scope.instance = otherInstance;
  expect(job('job_status', {}, id)).toMatchObject({ code: 'access_denied' });
  scope = { site, instance, user: owner, action: randomUUID() };
  db.query(userAction(scope.action, { message: 'Sí, elimina la selección' }));
  expect(job('job_submit', { expected_count: 1 }, id)).toMatchObject({ code: 'confirmation_required' });
  expect(job('job_submit', { expected_count: 1, approved: true }, id)).toMatchObject({ state: 'queued' });
  db.query(`UPDATE sites SET user_id='${member}' WHERE id='${site}';`);
  expect(tick()).toMatchObject({ outcome: 'failed' });
  expect(count()).toBe(3);
});

it('cancels pending batches and prunes expired staged payloads', () => {
  const { job_id: id } = job('job_open', { operation: 'delete' });
  job('job_add', { batch_number: 1, lead_ids: [a] }, id);
  expect(job('job_cancel', {}, id)).toMatchObject({ state: 'cancelled' });
  expect(tick()).toMatchObject({ processed: false });
  db.query(`UPDATE assistant_lead_bulk_jobs SET updated_at=now()-interval '8 days';`);
  db.query(service('SELECT assistant_lead_job_prune();'));
  expect(count('assistant_lead_bulk_jobs')).toBe(0);
  expect(count('assistant_lead_bulk_job_items')).toBe(0);
});

it('does not process later batches while a worker owns the job and retries after a lock timeout', async () => {
  const { job_id: id } = job('job_open', { operation: 'assign_to_me' });
  job('job_add', { batch_number: 1, lead_ids: [a] }, id);
  job('job_add', { batch_number: 2, lead_ids: [b] }, id);
  job('job_seal', { expected_count: 2 }, id);
  job('job_submit', { expected_count: 2 }, id);
  const holder = pgClient(`BEGIN; SELECT id FROM leads WHERE id='${a}' FOR UPDATE;\n\\echo LEAD_HELD`, false);
  const workerSql = service('SELECT assistant_lead_job_tick();');
  let worker: ReturnType<typeof pgClient> | undefined;
  try {
    await waitFor(() => holder.output().includes('LEAD_HELD'));
    worker = pgClient(`SET application_name='bulk_job_test'; ${workerSql}`);
    await waitFor(() => db.query(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name='bulk_job_test' AND wait_event_type='Lock');`) === 't');
    expect(tick()).toMatchObject({ processed: false });
    expect(JSON.parse((await worker.done).split('\n').at(-1)!)).toMatchObject({ outcome: 'retry' });
  } finally {
    holder.child.stdin.end('ROLLBACK;\n');
    await Promise.allSettled([holder.done, ...(worker ? [worker.done] : [])]);
  }
  expect(job('job_status', {}, id)).toMatchObject({ state: 'queued', completed_batches: 0 });
  expect(tick()).toMatchObject({ processed: false });
  db.query(`UPDATE assistant_lead_bulk_jobs SET due_at=now() WHERE id='${id}';`);
  expect(tick()).toMatchObject({ outcome: 'applied' });
  expect(db.query(`SELECT assignee_id FROM leads WHERE id='${b}';`)).toBe(member);
  expect(tick()).toMatchObject({ outcome: 'applied' });
  expect(job('job_status', {}, id)).toMatchObject({ state: 'completed', affected_count: 2 });
});

it('permits only the service RPC and requires a bound, server-admitted user action', () => {
  for (const role of ['anon', 'authenticated']) {
    expect(db.result(`SET ROLE ${role}; ${sql('delete', targets)}`).stderr).toContain('42501');
  }
  expect(db.result(service('SELECT * FROM assistant_lead_bulk_previews;')).stderr).toContain('42501');
  expect(db.result(`SET ROLE authenticated; ${userAction(randomUUID())}`).stderr).toContain('42501');
  expect(db.result(`SET ROLE authenticated; UPDATE instance_logs SET message='changed' WHERE id='${ownerAction}';`).stderr).toContain('42501');
  scope.action = keyAction;
  expect(call('assign_to_me', targets)).toMatchObject({ code: 'access_denied' });
  scope.action = ownerAction;
  db.query(`SET ROLE authenticated; UPDATE instance_logs SET details=details || '{"status":"cancelled"}' WHERE id='${ownerAction}';`);
  expect(call('assign_to_me', targets)).toMatchObject({ code: 'access_denied' });
  expect(db.result(`SET ROLE authenticated; UPDATE instance_logs SET details=details || '{"status":"running"}' WHERE id='${ownerAction}';`).stderr).toContain('42501');
});

it('requires a real preview bound to the user, conversation, target IDs, operation and payload', () => {
  const operation = 'change_status', batch = { ...targets, status: 'qualified' };
  const preview = call(operation, batch);
  expect(preview).toMatchObject({ success: true, matched_count: 2, affected_count: 0, preview_id: expect.any(String) });
  const mismatches: Parameters<typeof sql>[] = [
    [operation, batch, randomUUID()], [operation, { ...batch, lead_ids: [a, foreign] }, preview.preview_id],
    [operation, { ...batch, status: 'lost' }, preview.preview_id], ['assign_to_me', targets, preview.preview_id],
  ];
  for (const args of mismatches) expect(call(...args)).toMatchObject({ code: 'invalid_preview' });
  scope = { ...scope, user: member, action: memberAction };
  expect(call(operation, batch, preview.preview_id)).toMatchObject({ code: 'invalid_preview' });
  scope = { ...scope, user: owner, instance: otherInstance, action: otherAction };
  expect(call(operation, batch, preview.preview_id)).toMatchObject({ code: 'invalid_preview' });
  scope = { site, instance, user: owner, action: ownerAction };
  expect(call(operation, batch, preview.preview_id, 1)).toMatchObject({ code: 'invalid_preview' });
  expect(call(operation, { ...batch, lead_ids: [b, a] }, preview.preview_id)).toMatchObject({ success: true, affected_count: 2 });
  expect(db.query(`SELECT count(*) FROM leads WHERE site_id='${site}' AND status='qualified';`)).toBe('2');
});

it('does not issue a preview for foreign or unassigned rows and rechecks live access', () => {
  scope = { ...scope, user: member, action: memberAction };
  const denied = call('assign_to_me', { lead_ids: [a, b, foreign] });
  expect(denied).toMatchObject({ matched_count: 1, missing_lead_ids: expect.arrayContaining([a, foreign]) });
  expect(denied).not.toHaveProperty('preview_id');
  expect(call('delete', { lead_ids: [b] })).toMatchObject({ code: 'access_denied' });
  const batch = { lead_ids: [b] };
  const preview = call('assign_to_me', batch);
  db.query(`UPDATE site_members SET licensed=false WHERE id='${memberId}';`);
  expect(call('assign_to_me', batch, preview.preview_id, 1)).toMatchObject({ code: 'access_denied' });
  db.query(`UPDATE site_members SET licensed=true WHERE id='${memberId}';
    INSERT INTO site_member_location_restrictions VALUES('${site}','${memberId}');`);
  expect(call('assign_to_me', batch, preview.preview_id, 1)).toMatchObject({ code: 'access_denied' });
  expect(count('lead_events')).toBe(3);
});

it('previews and atomically assigns the exact batch to one teammate, with a durable receipt', () => {
  const operation = 'assign_to_member', batch = { ...targets, assignee_id: member };
  const preview = call(operation, { ...batch, assignee_id: member.toUpperCase() });
  expect(preview).toMatchObject({ success: true, matched_count: 2, affected_count: 0, assignee_id: member, preview_id: expect.any(String) });
  expect(count('lead_events')).toBe(3);
  expect(call(operation, { ...batch, assignee_id: owner }, preview.preview_id)).toMatchObject({ code: 'invalid_preview' });
  const receipt = call(operation, batch, preview.preview_id);
  expect(receipt).toMatchObject({ success: true, affected_count: 2, affected_lead_ids: [a, b].sort(), assignee_id: member, replayed: false });
  expect(db.query(`SELECT count(*) FROM leads WHERE site_id='${site}' AND assignee_id='${member}' AND status='new' AND user_id='${owner}';`)).toBe('2');
  db.query(`UPDATE site_members SET status='inactive' WHERE id='${memberId}';`);
  expect(call(operation, batch, preview.preview_id)).toEqual({ ...receipt, replayed: true });
  expect(count('lead_events')).toBe(5);
});

it('rejects nonmembers, membership IDs and unlicensed recipients before issuing a preview', () => {
  const operation = 'assign_to_member', outsider = randomUUID();
  db.query(`INSERT INTO site_members VALUES ('${randomUUID()}','${otherSite}','${outsider}','collaborator','active','{}',true,true);
    UPDATE site_members SET licensed=false WHERE id='${memberId}';`);
  for (const assignee_id of [outsider, memberId, member]) {
    expect(call(operation, { ...targets, assignee_id })).toEqual({ success: false, code: 'invalid_assignee' });
  }
  expect(db.result(service(sql(operation, targets))).stderr).toContain('22023');
  expect(count('assistant_lead_bulk_previews')).toBe(0);
});

it('keeps the existing lead selection restrictions when assigning to a teammate', () => {
  scope = { ...scope, user: member, action: memberAction };
  const preview = call('assign_to_member', { lead_ids: [a, b, foreign], assignee_id: owner });
  expect(preview).toMatchObject({ matched_count: 1, missing_lead_ids: expect.arrayContaining([a, foreign]) });
  expect(preview).not.toHaveProperty('preview_id');
  expect(count('lead_events')).toBe(3);
});

it('rejects the entire assignment when the teammate loses access during apply', async () => {
  const operation = 'assign_to_member', batch = { ...targets, assignee_id: member };
  const preview = call(operation, batch);
  const [, result] = await raceWithCommittedChange(`UPDATE site_members SET status='inactive' WHERE id='${memberId}';`,
    service(sql(operation, batch, preview.preview_id)));
  expect(result).toMatchObject({ success: false, code: 'invalid_assignee' });
  expect(count('lead_events')).toBe(3);
}, 12000);

it('does not apply a stale delete when a lead changes without advancing updated_at, even if restored', () => {
  const preview = call('delete', targets);
  expect(call('delete', { ...targets, approved: true }, preview.preview_id)).toMatchObject({ code: 'confirmation_required' });
  scope.action = randomUUID(); db.query(userAction(scope.action, { message: 'Adelante, bórralos' }));
  db.query(`UPDATE leads SET status='lost' WHERE id='${a}'; UPDATE leads SET status='new' WHERE id='${a}';`);
  expect(call('delete', { ...targets, approved: true }, preview.preview_id)).toMatchObject({ code: 'selection_changed' });
  expect(count()).toBe(3);
});

it('rolls back the entire delete on a conflicting reference and replays the successful receipt once', () => {
  const preview = call('delete', targets);
  scope.action = randomUUID(); db.query(userAction(scope.action, { message: 'Adelante, bórralos' }));
  db.query(`INSERT INTO lead_links VALUES('${b}');`);
  expect(db.result(service(sql('delete', { ...targets, approved: true }, preview.preview_id))).stderr).toContain('23503');
  expect(count()).toBe(3);
  expect(count('lead_events')).toBe(3);
  db.query('DELETE FROM lead_links;');
  const deleted = call('delete', { ...targets, approved: true }, preview.preview_id);
  expect(deleted).toMatchObject({ success: true, affected_count: 2, replayed: false });
  expect(call('delete', { ...targets, approved: true }, preview.preview_id)).toEqual({ ...deleted, replayed: true });
  expect(count()).toBe(1);
  expect(count('lead_events')).toBe(5);
});

it('recovers the original create receipt after expiry without re-inserting phone-only leads', () => {
  const batch = { leads: [{ name: 'Call contact', phone: '+12025550120', status: 'new' },
    { name: 'Email contact', email: 'contact@example.test', company: 'Example', status: 'new' }] };
  const preview = call('create', batch);
  expect(count()).toBe(3);
  expect(call('create', batch).preview_id).toBe(preview.preview_id);
  const receipt = call('create', batch, preview.preview_id);
  expect(receipt).toMatchObject({ success: true, affected_count: 2, replayed: false });
  db.query(`UPDATE assistant_lead_bulk_previews SET created_at=now()-interval '1 hour' WHERE id='${preview.preview_id}';`);
  expect(call('create', batch, preview.preview_id)).toEqual({ ...receipt, replayed: true });
  expect(call('create', batch).preview_id).toBe(preview.preview_id);
  expect(db.query(`SELECT count(*) FROM leads WHERE phone='+12025550120';`)).toBe('1');
  expect(count('lead_events')).toBe(5);
});

it('rejects an expired unused preview and aborts an entire batch when a target disappears', () => {
  const preview = call('assign_to_me', targets);
  db.query(`UPDATE assistant_lead_bulk_previews SET created_at=now()-interval '1 hour' WHERE id='${preview.preview_id}';`);
  expect(call('assign_to_me', targets, preview.preview_id)).toMatchObject({ code: 'invalid_preview' });
  const fresh = call('assign_to_me', targets);
  db.query(`DELETE FROM leads WHERE id='${b}';`);
  expect(call('assign_to_me', targets, fresh.preview_id)).toMatchObject({ code: 'selection_changed' });
  expect(db.query(`SELECT assignee_id IS NULL FROM leads WHERE id='${a}';`)).toBe('t');
});

it('serializes concurrent retries of a create preview and writes once', async () => {
  const batch = { leads: [{ name: 'Concurrent contact', phone: '+12025550121', status: 'new' }] };
  const preview = call('create', batch);
  const apply = service(sql('create', batch, preview.preview_id, 1));
  const [first, second] = await raceWithCommittedChange(apply, apply);
  const receipt = JSON.parse(first.split('\n')[0]);
  expect(receipt).toMatchObject({ success: true, affected_count: 1, replayed: false });
  expect(second).toEqual({ ...receipt, replayed: true });
  expect(count()).toBe(4);
  expect(count('lead_events')).toBe(4);
}, 12000);

it('compares the locked row after a concurrent edit and deletes nothing', async () => {
  const preview = call('delete', targets);
  scope.action = randomUUID(); db.query(userAction(scope.action, { message: 'Adelante, bórralos' }));
  const [, result] = await raceWithCommittedChange(`UPDATE leads SET status='qualified' WHERE id='${a}';`,
    service(sql('delete', { ...targets, approved: true }, preview.preview_id)));
  expect(result).toMatchObject({ code: 'selection_changed' });
  expect(count()).toBe(3);
}, 12000);

it('rechecks the role after a concurrent revocation before deleting', async () => {
  db.query(`UPDATE site_members SET role='admin',restrict_to_assigned_only=false WHERE id='${memberId}';`);
  scope = { ...scope, user: member, action: memberAction };
  const preview = call('delete', targets);
  scope.action = randomUUID(); db.query(userAction(scope.action, { user: member, message: 'Adelante, bórralos' }));
  const [, result] = await raceWithCommittedChange(`UPDATE site_members SET role='collaborator' WHERE id='${memberId}';`,
    service(sql('delete', { ...targets, approved: true }, preview.preview_id)));
  expect(result).toMatchObject({ code: 'access_denied' });
  expect(count()).toBe(3);
}, 12000);