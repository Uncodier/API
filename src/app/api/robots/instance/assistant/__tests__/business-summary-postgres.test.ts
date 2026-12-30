import { randomUUID } from 'node:crypto';
import { freshPostgres } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

const [site, actor, instance, req, session, lease, worker, id, quote, branch] = Array.from({length:10}, () => randomUUID());
const literal = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'`;
let db: ReturnType<typeof freshPostgres>;

beforeAll(() => {
  db = freshPostgres();
  db.query(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    GRANT authenticated TO service_role;
    CREATE SCHEMA assistant_business_private; GRANT USAGE ON SCHEMA assistant_business_private TO service_role;
    CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO authenticated;
    CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$SELECT current_setting('request.jwt.claims')::jsonb$$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$SELECT auth.jwt()->>'role'$$;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT (auth.jwt()->>'sub')::uuid$$;
    CREATE TABLE harness_sessions(id uuid,site_id uuid,user_id uuid,lease_owner text,lease_expires_at timestamptz,snapshot jsonb);
    INSERT INTO harness_sessions VALUES('${session}','${site}','${actor}','${lease}',now()+interval '5 minutes','{}');
    GRANT SELECT ON harness_sessions TO service_role;
    CREATE FUNCTION assert_requirement_runner_actor(uuid,text,int,uuid,uuid,uuid,uuid) RETURNS jsonb LANGUAGE sql AS $$
      SELECT jsonb_build_object('state',CASE WHEN ($1,$2,$3,$4,$5,$6,$7)=('${req}'::uuid,'${worker}',2,'${session}'::uuid,
        '${site}'::uuid,'${actor}'::uuid,'${instance}'::uuid) AND current_user='service_role'
        THEN coalesce(current_setting('fixture.state',true),'owner') ELSE 'inactive' END)$$;
    CREATE FUNCTION read_workspace_screen_scope(uuid) RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object(
      'site_id',$1,'actor_id',auth.uid(),'role',coalesce(current_setting('fixture.actor',true),'owner'),'location_restricted',false,
      'blocked_screens',coalesce(current_setting('fixture.blocked',true),'[]')::jsonb)$$;
    CREATE FUNCTION sales_contract_access(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT auth.uid()='${actor}' AND $1='${site}'
      AND current_user='authenticated' AND current_setting('fixture.revoked',true) IS NULL $$;
    CREATE FUNCTION site_user_has_effective_access(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$SELECT $1='${site}' AND $2='${actor}'$$;
    CREATE TABLE remote_instances(id uuid,site_id uuid,user_id uuid,is_archived boolean);
    INSERT INTO remote_instances VALUES('${instance}','${site}','${actor}',false);
    CREATE TABLE sales_contracts(id uuid,site_id uuid,revision int,status text,renewal date,quotation_id uuid,subscription_id uuid,
      lead_id uuid,body text,recipients text[],signing_layout jsonb);
    INSERT INTO sales_contracts VALUES('${id}','${site}',2,'draft',DATE '2030-01-12','${quote}',NULL,NULL,'Private clause',ARRAY['Private person'],'[]');
    CREATE TABLE sales_contract_library(site_id uuid,title text,revision int,kind text,status text,id uuid);
    INSERT INTO sales_contract_library VALUES('${site}','Template',1,'template','approved',gen_random_uuid());
    CREATE TABLE sales_contract_versions(site_id uuid,contract_id uuid,revision int,snapshot jsonb);
    INSERT INTO sales_contract_versions VALUES('${site}','${id}',1,'{"body":"Previous"}');
    CREATE TABLE sales(site_id uuid,subscription_id uuid,lead_id uuid,amount_due numeric,currency text,status text);
    CREATE TABLE quotations(site_id uuid,id uuid,purpose text,status text,lead_id uuid,valid_until timestamptz);
    INSERT INTO quotations VALUES('${site}','${quote}','sales','accepted',gen_random_uuid(),null);
    CREATE SCHEMA sales_contract_private; GRANT USAGE ON SCHEMA sales_contract_private TO authenticated;
    CREATE FUNCTION sales_contract_private.billing_counts(uuid,uuid,int) RETURNS jsonb LANGUAGE sql AS $$SELECT NULL::jsonb$$;
    CREATE FUNCTION contract_progress(uuid,uuid,int) RETURNS jsonb LANGUAGE sql AS $$SELECT NULL::jsonb$$;
    ${['remote_instances','sales_contracts','sales_contract_versions','sales_contract_library','sales','quotations'].map(table => `
      ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; GRANT SELECT ON ${table} TO authenticated;
      CREATE POLICY visible ON ${table} FOR SELECT TO authenticated USING(site_id='${site}' AND auth.uid()='${actor}'
        AND current_setting('fixture.hidden',true) IS DISTINCT FROM '${table}');`).join('\n')}
    CREATE SCHEMA recruitment_private;
    CREATE FUNCTION recruitment_private.authorize(uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
      IF auth.uid() IS DISTINCT FROM '${actor}' OR current_setting('fixture.revoked',true) IS NOT NULL THEN RAISE insufficient_privilege; END IF; END $$;
    CREATE TABLE locations(site_id uuid,id uuid,name text); INSERT INTO locations VALUES('${site}','${branch}','North');
    CREATE TABLE recruitment_private.openings(id uuid,site_id uuid,slug text,branch uuid,department text,state text);
    INSERT INTO recruitment_private.openings SELECT gen_random_uuid(),'${site}','opening-'||n,'${branch}','Team','Open' FROM generate_series(1,6) n;
    CREATE TABLE recruitment_private.applications(id uuid,site_id uuid,job uuid,stage text,created timestamptz);
    INSERT INTO recruitment_private.applications SELECT gen_random_uuid(),site_id,id,'Applied',now()-interval '3 days' FROM recruitment_private.openings;
    CREATE TABLE recruitment_private.talent_pool(site_id uuid,candidate uuid);
    CREATE TABLE recruitment_private.candidates(site_id uuid,id uuid,consent boolean);
    CREATE TABLE recruitment_private.interviews(site_id uuid,application uuid,cancelled boolean,starts timestamptz,ends timestamptz,rating integer);
    CREATE TABLE recruitment_private.offers(site_id uuid,application uuid,state text,expires date);`);
  db.migrate('20261230042000_requirement_business_summary.sql');
}, 20000);
afterAll(() => db?.stop());

function call(name: string, args: object, overrides: object = {}) {
  const envelope = { action:'call', name, args:JSON.stringify(args), ...overrides };
  const snapshot = { status:'running', request:{requirementId:req},pending:{call:{name:'tools',arguments:JSON.stringify(envelope)}} };
  db.query(`UPDATE harness_sessions SET snapshot=${literal(snapshot)}`);
  return `SELECT public.requirement_business_summary('${site}','${actor}','${instance}','${req}','${session}',
    '${worker}',2,'${lease}','${name}',${literal(args)});`;
}
const run = (sql:string, setup='') => JSON.parse(db.query(`SET ROLE service_role; ${setup} ${sql}`).split('\n').at(-1)!);

test('nine delegated tools return only actor-scoped projections; no human approval or draft handle', () => {
  const version = { id, revision:2 };
  for (const input of [{action:'list'}, {action:'get',id}, {action:'renewals_due',from:'2030-01-01',to:'2030-02-01'},
    {action:'for_quote',quotation_id:quote}]) {
    const sql = call('sales_contracts',input);
    expect(run(sql)).toMatchObject({rows:[version],more:false});
    expect(run(sql,"SET fixture.hidden='sales_contracts';")).toEqual({rows:[],more:false});
  }
  for (const action of ['check','compare','summarize','prepare_send']) {
    const result = run(call('sales_contract_review',{ action,...version,...(action==='compare' && {previous:1}) }));
    expect(result).toMatchObject({revision:2,recipients:1});
    expect(JSON.stringify(result)).not.toContain('Private');
  }
  expect(run(call('sales_contract_draft',{action:'preview',quotation_id:quote}))).toMatchObject({saved:false});
  expect(run(call('sales_contract_draft',{action:'propose_revision',...version}))).toMatchObject({saved:false});
  expect(run(call('sales_contract_draft',{action:'templates',search:'temp'}))).toMatchObject({rows:[{title:'Template'}]});
  expect(run(call('sales_contract_billing',{action:'status',...version}))).toMatchObject({issued:0});
  expect(run(call('hr_jobs',{action:'list'}))).toEqual({count:6});
  expect(run(call('hr_jobs',{action:'list',opening:'opening-1'}))).toEqual({count:null});
  expect(run(call('hr_applications',{action:'stage_counts'}))).toMatchObject({Applied:6,Hired:null});
  expect(run(call('hr_applications',{action:'overdue'}))).toEqual({count:6});
  for (const [tool,action] of [['hr_candidates','pool_counts'],['hr_interviews','upcoming'],['hr_interviews','feedback_due'],
    ['hr_offers','expiring'],['hr_offers','handoff_pending']]) expect(run(call(tool,{action}))).toEqual({count:null});
  expect(db.query('SELECT count(*) FROM assistant_business_private.summary_gate')).toBe('0');
});

test('rejects changed authority, mismatched checkpoints and provider calls, restoring the outer principal', () => {
  const deny = (sql:string,role='service_role') => expect(db.result(`SET ROLE ${role}; ${sql}`).stderr).toContain('42501');
  const sql = call('hr_jobs',{action:'list'});
  for (const value of [actor,site,instance,worker,req,session,lease]) deny(sql.replace(value,randomUUID()));
  for (const role of ['authenticated','anon']) deny(sql,role);
  for (const setting of ["state='shared'","state='inactive'","actor='admin'","revoked='true'","blocked='[\"hrJobs\"]'",
    "hidden='remote_instances'"]) deny(`SET fixture.${setting}; ${sql}`);
  expect(db.query(`SET ROLE service_role; SET request.jwt.claims='{}'; ${sql} SELECT current_user,current_setting('request.jwt.claims');`)).toMatch(/service_role\|\{\}$/);
  deny(call('hr_jobs',{action:'create_draft'}));
  deny(call('hr_jobs',{action:'list'},{tool_origin:'provider'}));
  deny(call('sales_contracts',{action:'list'},{args:'{"action":"get"}'}));
  deny(`SET fixture.revoked='true'; ${call('sales_contracts',{action:'list'})}`);
  deny(call('sales_contract_draft',{action:'create_draft',apply:true}));
  deny(call('sendEmail',{action:'send'}));
});