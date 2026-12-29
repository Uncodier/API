import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { freshPostgres } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

it('checks the active objective actor against shared instance RLS and returns only their attachments',()=>{
  const db=freshPostgres();
  const [site,actor,other,instance,req,session]=Array.from({length:6},()=>randomUUID());
  const original=readFileSync('supabase/migrations/20261014030000_agent_driven_requirement_cron.sql','utf8');
  const definition=(name:string)=>{
    const start=original.indexOf(`CREATE FUNCTION public.${name}(`);
    if (start<0) throw Error('Missing scheduler function');
    return original.slice(start,original.indexOf('$$;',start)+3);
  };
  try {
    db.query(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      GRANT authenticated TO service_role;
      CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO authenticated;
      CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql AS $$SELECT current_setting('request.jwt.claims')::jsonb$$;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT (auth.jwt()->>'sub')::uuid$$;
      CREATE TABLE requirements(id uuid,site_id uuid,user_id uuid,status text,metadata jsonb,cron_lock_active boolean,cron_lock_run_id text,cron_lock_expires_at timestamptz);
      CREATE TABLE harness_requirement_runs(requirement_id uuid,site_id uuid,session_id uuid,generation integer);
      CREATE TABLE harness_sessions(id uuid,site_id uuid,user_id uuid,snapshot jsonb,lease_expires_at timestamptz);
      CREATE TABLE remote_instances(id uuid,site_id uuid,user_id uuid,created_by uuid,is_archived boolean,status text,visible boolean);
      CREATE TABLE instance_plans(site_id uuid,instance_id uuid,status text,metadata jsonb);
      CREATE TABLE instance_logs(id uuid,site_id uuid,instance_id uuid,log_type text,trusted_user_action boolean,details jsonb,created_at timestamptz);
      CREATE TABLE assets(id uuid,site_id uuid,instance_id uuid,user_id uuid,name text,created_at timestamptz DEFAULT now());
      GRANT SELECT ON requirements TO service_role;
      GRANT SELECT ON remote_instances,assets TO authenticated,service_role;
      ALTER TABLE remote_instances ENABLE ROW LEVEL SECURITY; ALTER TABLE assets ENABLE ROW LEVEL SECURITY;
      CREATE POLICY parent ON remote_instances FOR SELECT TO authenticated USING(visible AND auth.uid()='${actor}');
      CREATE POLICY attachments ON assets FOR SELECT TO authenticated USING(user_id=auth.uid());
      CREATE FUNCTION public.instance_row_access(uuid,uuid,uuid) RETURNS boolean LANGUAGE sql AS $$SELECT $3=auth.uid()$$;
      CREATE FUNCTION public.user_can(uuid,text) RETURNS boolean LANGUAGE sql AS $$SELECT $1='${site}' AND $2='insert'$$;
      CREATE FUNCTION public.read_workspace_screen_scope(uuid) RETURNS jsonb LANGUAGE sql AS $$
        SELECT jsonb_build_object('site_id',$1,'actor_id',auth.uid(),'role','collaborator','location_restricted',false,
          'blocked_screens',coalesce(current_setting('fixture.blocked',true),'[]')::jsonb)$$;
      CREATE FUNCTION public.procurement_workflow_instance_can_read(uuid,uuid,uuid) RETURNS boolean LANGUAGE sql AS $$
        SELECT $1='${site}' AND $2='${instance}' AND $3='${actor}' AND current_setting('fixture.revoked',true) IS NULL$$;
      INSERT INTO requirements VALUES('${req}','${site}','${actor}','in-progress',
        '{"runner_instance_id":"${instance}","requirement_execution_generation":2}',true,'cycle',now()+interval '2 minutes');
      INSERT INTO harness_requirement_runs VALUES('${req}','${site}','${session}',2);
      INSERT INTO remote_instances VALUES('${instance}','${site}','${other}','${actor}',false,'running',true);
      INSERT INTO assets VALUES(gen_random_uuid(),'${site}','${instance}','${actor}','allowed.csv'),
        (gen_random_uuid(),'${site}','${instance}','${other}','other.csv');
      ${definition('agent_requirement_runner_allowed')}
      ${definition('assert_agent_requirement_run')}`);
    db.migrate('20261229031600_requirement_runner_actor.sql');
    const call=`SELECT public.assert_requirement_runner_actor('${req}','cycle',2,'${session}','${site}','${actor}','${instance}',0);`;
    const check=(change='',query=call)=>JSON.parse(db.query(`${change} SET ROLE service_role; ${query}`).split('\n').at(-1)!);
    const shared=check();
    expect(shared.state).toBe('shared');
    expect(shared.assets.map((a:any)=>a.name)).toEqual(['allowed.csv']);
    expect(check(`SET fixture.blocked='["assets"]';`)).toEqual({state:'shared',assets:[]});
    for(const change of [`SET fixture.blocked='["requirements"]';`,`SET fixture.revoked='true';`,
      'BEGIN; UPDATE remote_instances SET visible=false;',`BEGIN; UPDATE remote_instances SET created_by='${other}';`]) {
      expect(check(change)).toEqual({state:'denied'});
    }
    for(const wrong of [req,session,site,actor,instance,'cycle']) expect(check('',call.replace(wrong,randomUUID()))).toEqual({state:'inactive'});
    expect(check('BEGIN; UPDATE remote_instances SET is_archived=true;')).toEqual({state:'inactive'});
    expect(check(`BEGIN; UPDATE remote_instances SET user_id='${actor}';`)).toEqual({state:'owner'});
    for(const role of ['anon','authenticated']) expect(db.result(`SET ROLE ${role}; ${call}`).stderr).toContain('42501');
    expect(db.query(`SET ROLE service_role; SET request.jwt.claims='{}'; ${call} SELECT current_user,current_setting('request.jwt.claims');`)).toMatch(/service_role\|\{\}$/);
  } finally { db.stop(); }
},20000);