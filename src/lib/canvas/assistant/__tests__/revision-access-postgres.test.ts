import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isolatedStore } from './postgres-fixture';
import { revisionTools } from '../revision-access';
import type { ToolRun } from '@/lib/services/tool-execution-context';
import { BoundToolSet } from '@/app/api/agents/tools/router/tool-routing-policy';
import { routeTools } from '@/app/api/agents/tools/router/assistantProtocol';

jest.mock('@/lib/services/embeddings-service',()=>({EmbeddingsService:{}}));
jest.mock('@/app/api/agents/tools/router/screen-access',()=>({
  ...jest.requireActual('@/app/api/agents/tools/router/screen-access'),
  loadToolScreenAccess:async()=>({isAdmin:true,isSiteOwner:true,blockedScreens:[]}),
}));

const [site,user,instance,other]=Array.from({length:4},()=>randomUUID());
const store=isolatedStore(site,user);
const migration='20261224004000_canvas_revision_delegation.sql';
const scope={siteId:site,userId:user,instanceId:instance};
const marker=randomUUID();
let canvas:string;
beforeAll(async()=>{
  store.start();
  // Real Canvas RLS, check_host, command and revision engine. Minimal owner
  // tables, no network; other hosts' authority predicates are isolated below.
  store.db(`ALTER TABLE instance_logs ADD COLUMN id uuid, ADD COLUMN user_id uuid;
    CREATE TABLE auth.users(id uuid,is_anonymous boolean DEFAULT false,deleted_at timestamptz,banned_until timestamptz);
    INSERT INTO auth.users(id) VALUES('${user}');
    CREATE TABLE site_member_location_restrictions(site_id uuid,site_member_id uuid);
    CREATE FUNCTION site_user_has_effective_access(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$
      SELECT EXISTS(SELECT FROM public.sites WHERE id=$1 AND user_id=$2 AND archived_at IS NULL) $$;
    INSERT INTO remote_instances(id,site_id,user_id,created_by,status) VALUES('${instance}','${site}','${user}','${user}','running');
    CREATE TABLE instance_plans(id uuid,site_id uuid,instance_id uuid,user_id uuid,status text,steps jsonb,metadata jsonb,parent_plan_id uuid);
    CREATE TABLE workflow_runs(id uuid,run_plan_id uuid,site_id uuid,instance_id uuid,user_id uuid,template_plan_id uuid,
      claim_token uuid,claim_expires_at timestamptz,status text);
    CREATE SCHEMA workflow_turn_private;
    CREATE TABLE workflow_turn_private.checkpoints(plan_id uuid,site_id uuid,instance_id uuid,user_id uuid,step_id text,
      run_id uuid,owner_token uuid,phase text,version bigint,binding text);
    CREATE TABLE requirements(id uuid,user_id uuid,site_id uuid,metadata jsonb,status text,cron_lock_active boolean,
      cron_lock_run_id text,cron_lock_expires_at timestamptz);
    CREATE TABLE harness_sessions(id uuid,site_id uuid,user_id uuid,snapshot jsonb,lease_owner text,lease_expires_at timestamptz);
    CREATE TABLE harness_requirement_runs(requirement_id uuid,site_id uuid,session_id uuid,generation integer);
    CREATE TABLE requirement_commands(requirement_id uuid,applied_at timestamptz);
    CREATE FUNCTION agent_requirement_runner_allowed(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $2='${instance}' $$;
    CREATE TABLE plan_claims(plan_id uuid,owner_id uuid);
    CREATE FUNCTION orphan_plan_claim_active(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$
      SELECT EXISTS(SELECT FROM public.plan_claims WHERE plan_id=$1 AND owner_id=$2) $$;
    CREATE FUNCTION read_assistant_plan_control(uuid,uuid,uuid,uuid) RETURNS jsonb LANGUAGE sql AS $$
      SELECT jsonb_build_object('plan_id',plan_id,'outcome','start_requested') FROM public.plan_claims WHERE owner_id=$4 $$;`);
  store.db(readFileSync(`supabase/migrations/${migration}`,'utf8'));
  canvas=(await store.store().rpc('canvas_command',{p_site_id:site,p_operation_id:randomUUID(),
    p_command:{action:'create',title:marker,html:`<main>${marker}</main>`}})).canvas_id;
},20000);
afterAll(()=>store.stop());

function seed(mode:'gear'|'plan'|'manual'|'workflow'|'requirement') {
  const host=mode==='manual'?'plan':mode;
  const [workId,run,token]=Array.from({length:3},()=>randomUUID());
  const stepId=host==='plan'||host==='workflow'?'step-1':'';
  const owner=host==='workflow'?randomBytes(32).toString('hex'):randomUUID();
  const generation=host==='plan'?0:1;
  const details={status:'running',gear_independent_turn:true,assistant_recovery:{version:1,inFlight:true,
    inFlightKind:'turn',turnDispatched:true,turnId:owner,respawnCount:1,execution:{agentType:'gear',executionMode:'direct'}}};
  const fields=`'${site}','${instance}','${user}'`;
  const step={id:stepId,status:'in_progress',result:{assistant_execution:{
    [mode==='manual'?'plan_control_action_id':'orphan_plan_claim_id']:owner}}};
  if(host==='gear') store.db(`INSERT INTO instance_logs(id,site_id,instance_id,user_id,log_type,trusted_user_action,details)
    VALUES('${workId}',${fields},'user_action',true,'${JSON.stringify(details)}')`);
  if(host==='plan') store.db(`INSERT INTO plan_claims VALUES('${workId}','${owner}');
    INSERT INTO instance_plans VALUES('${workId}',${fields},'in_progress','${JSON.stringify([step])}','{}',NULL)`);
  if(host==='workflow') store.db(`INSERT INTO instance_plans VALUES('${workId}',${fields},'in_progress','[]','{"workflow_run":true}','${run}');
    INSERT INTO workflow_runs VALUES('${run}','${workId}',${fields},'${run}','${token}',now()+interval '1 minute','in_progress');
    INSERT INTO workflow_turn_private.checkpoints VALUES('${workId}',${fields},'${stepId}','${run}','${token}','running',1,'${owner}')`);
  if(host==='requirement') store.db(`INSERT INTO requirements VALUES('${run}','${user}','${site}',
    '{"requirement_execution_generation":1,"runner_instance_id":"${instance}"}','in-progress',true,'${owner}',now()+interval '1 minute');
    INSERT INTO harness_requirement_runs VALUES('${run}','${site}','${workId}',1);
    INSERT INTO harness_sessions VALUES('${workId}','${site}','${user}',
      '{"status":"running","request":{"requirementId":"${run}"}}','${token}',now()+interval '1 minute')`);
  const target=`'${site}','${instance}','${host}','${workId}','${stepId}'`;
  const grant=`SELECT consent_canvas_revision(${target},'${canvas}',1,now()+interval '1 hour')`;
  const revoke=`SELECT revoke_canvas_revision(${target})`;
  const witness:ToolRun={host,workId,owner,generation,stepId,assertActive:jest.fn()};
  const verify=(id=owner,version=generation)=>`SELECT verify_delegated_canvas_revision('${site}','${instance}','${user}',
    '${host}','${workId}','${stepId}','${id}',${version})`;
  const service=(query:string)=>store.db(`SET ROLE service_role; ${query}`);
  return {grant,revoke,verify,service,witness,run};
}

it.each(['gear','manual','plan','workflow','requirement'] as const)('A6/A7: %s gets one scoped fact, not a document or transfer permission',async mode=>{
  const {grant,revoke,verify,service,witness}=seed(mode);
  const read=jest.fn(async()=>({success:true}));
  const inspect=revisionTools(scope,witness,async args=>{
    expect(args).toEqual({p_site:site,p_instance:instance,p_actor:user,p_host:witness.host,p_work:witness.workId,
      p_step:witness.stepId,p_owner:witness.owner,p_generation:witness.generation});
    return service(verify())==='t';
  });
  const [router]=routeTools([{name:'record',parameters:{type:'object'},description:'Records',execute:read},
    new BoundToolSet('canvasRevision',scope,inspect)], scope);
  const call=(name:string,args={})=>router.execute({action:'call',name,args});
  expect((await call('verify_canvas_revision')).success).toBe(false);
  expect(()=>service(grant)).toThrow();
  expect(()=>store.as(verify())).toThrow();
  expect(()=>store.as(grant,other)).toThrow();
  expect(store.as(grant)).toBe('t');
  expect(service(verify(randomUUID()))).toBe('f');
  expect(service(verify(witness.owner,witness.generation+1))).toBe('f');
  expect((await call('record')).success).toBe(true);
  const receipt=await call('verify_canvas_revision');
  expect(receipt).toMatchObject({success:true,result:{ok:true,output:{revision_verified:true,content_read:false}}});
  expect((await call('record')).success).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  expect((await call('verify_canvas_revision',{canvas_id:canvas})).success).toBe(false);
  expect((await call('read_canvas',{canvas_id:canvas})).success).toBe(false);
  expect((await call('write_on_canvas')).success).toBe(false);
  const held=(await inspect())[0];
  expect(store.as(revoke,other)).toBe('f');
  expect(store.as(revoke)).toBe('t');
  expect(store.as(grant)).toBe('f');
  expect((await held.execute({})).success).toBe(false);
  expect((await call('verify_canvas_revision')).success).toBe(false);
  for(const secret of [marker,canvas,witness.owner,witness.workId]) expect(JSON.stringify([receipt,read.mock.calls])).not.toContain(secret);
});

it('rechecks expiry, actor, rollout, current ownership and head revision after consent',async()=>{
  const {grant,verify,service,witness}=seed('gear');
  expect(()=>store.as(grant.replace('1 hour','2 days'))).toThrow();
  expect(store.as(grant)).toBe('t');
  for(const update of ["UPDATE canvas_site_features SET assistant_enabled=false", "UPDATE auth.users SET banned_until=now()+interval '1 hour'",
    "UPDATE instance_logs SET details=details||'{\"status\":\"paused\"}'",'UPDATE remote_instances SET is_archived=true',
    "UPDATE screen_turn_private.revision_consents SET expires_at=now()-interval '1 minute'"]) {
    expect(store.db(`BEGIN; ${update}; SET LOCAL ROLE service_role; ${verify()}; ROLLBACK;`)).toBe('f');
  }
  expect(service(verify())).toBe('t');
  expect(service(verify().replace(witness.workId,randomUUID()))).toBe('f');
  await store.store().rpc('canvas_command',{p_site_id:site,p_operation_id:randomUUID(),
    p_command:{action:'rename',title:'Changed',expected_version:1,canvas_id:canvas}});
  expect(service(verify())).toBe('f');
});