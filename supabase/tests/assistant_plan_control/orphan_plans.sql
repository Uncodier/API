-- Supply the same plan lifecycle defaults as the shared table before loading the new DDL.
ALTER TABLE instance_plans ADD error_message text, ADD actual_duration_minutes int, ADD steps_completed int DEFAULT 0,
  ADD steps_total int DEFAULT 1, ADD retry_count int DEFAULT 0, ADD progress_percentage int DEFAULT 0, ADD results jsonb DEFAULT '{}',
  ADD artifacts jsonb DEFAULT '[]', ADD depends_on jsonb DEFAULT '[]', ADD blocks jsonb DEFAULT '[]', ADD instructions text;
CREATE TABLE requirement_archived_runner_reassignments(instance_id uuid,previous_instance_id uuid);
CREATE TABLE requirement_migration_retirements(LIKE requirement_status);
CREATE TABLE cloud_files(LIKE requirement_status); CREATE TABLE cloud_file_operations(LIKE requirement_status);
INSERT INTO remote_instances(id,site_id,user_id) VALUES(fixture.id(40),fixture.id(10),fixture.id(2));
SELECT fixture.action(400,'{}',2,40);
CREATE FUNCTION fixture.birth(n int,a int DEFAULT 400,x jsonb DEFAULT '[{"id":"a","order":1,"status":"pending","retry_count":0,"started_at":null,"result":null,"artifacts":[],"metadata":{}}]')
RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.instance_plans(id,site_id,instance_id,user_id,status,metadata,steps) VALUES(fixture.id(n),fixture.id(10),fixture.id(40),fixture.id(2),
    'blocked',jsonb_build_object('orphan_plan_action_id',fixture.id(a)),x);
  UPDATE public.instance_plans SET status='pending' WHERE id=fixture.id(n);
$$;
SELECT fixture.birth(401); -- historical, even if its writable metadata is exactly right
\ir ../../migrations/20261214020000_ready_orphan_plans.sql
CREATE FUNCTION fixture.enqueue(n int,a int DEFAULT 400) RETURNS boolean LANGUAGE sql AS $$
  SELECT public.enqueue_ready_orphan_plan(fixture.id(n),fixture.id(10),fixture.id(40),fixture.id(2),fixture.id(a)); $$;
CREATE FUNCTION fixture.check_bool(actual boolean,expected boolean,reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF actual IS DISTINCT FROM expected THEN RAISE EXCEPTION '% (expected %, got %)',reason,expected,actual; END IF; END $$;
CREATE FUNCTION fixture.hidden(n int) RETURNS void LANGUAGE plpgsql AS $$ BEGIN
  IF fixture.id(n) IN (SELECT public.list_ready_orphan_plans()) OR public.claim_ready_orphan_plan(fixture.id(n)) IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected admission for %',n; END IF;
END $$;
DO $$ DECLARE f regprocedure; r text; BEGIN
 FOREACH f IN ARRAY ARRAY['public.enqueue_ready_orphan_plan(uuid,uuid,uuid,uuid,uuid)'::regprocedure,
   'public.list_ready_orphan_plans()'::regprocedure,'public.claim_ready_orphan_plan(uuid)'::regprocedure,
   'public.orphan_plan_claim_active(uuid,uuid)'::regprocedure] LOOP
   FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
     PERFORM fixture.check_bool(has_function_privilege(r,f,'EXECUTE'),r='service_role','RPC grant '||f||' '||r);
   END LOOP;
 END LOOP;
 FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_schema_privilege(r,'assistant_plan_private','USAGE') OR has_table_privilege(r,'assistant_plan_private.orphans','INSERT,UPDATE,SELECT,DELETE') THEN
     RAISE EXCEPTION 'Private state exposed to %',r; END IF;
 END LOOP;
END $$;
SET ROLE authenticated;
DO $$ BEGIN BEGIN PERFORM fixture.birth(402); RAISE EXCEPTION 'Browser birth accepted'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $$;
SET ROLE service_role;
SELECT fixture.check_bool(fixture.enqueue(401),false,'historical plan');
SELECT fixture.birth(402); SELECT fixture.check_bool(fixture.enqueue(402,401),false,'wrong action');
SELECT fixture.check_bool(public.enqueue_ready_orphan_plan(fixture.id(402),fixture.id(10),fixture.id(40),fixture.id(1),fixture.id(400)),false,'wrong user');
SELECT fixture.check_bool(fixture.enqueue(402),true,'native creation'); SELECT fixture.check_bool(fixture.enqueue(402),true,'idempotent enqueue');
SELECT fixture.hidden(402); -- Ask still running
-- A8: even if the enqueue acknowledgement was lost, the durable row must be
-- recoverable after the *same* live turn settles, not after a separate unlock.
BEGIN;
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery}',
  (details->'assistant_recovery')||jsonb_build_object('turnId',gen_random_uuid(),'inFlightSince',now(),
    'toolObservations','[]'::jsonb)) WHERE id=fixture.id(400);
SELECT fixture.hidden(402);
UPDATE instance_logs SET details=details||jsonb_build_object('status','completed','assistant_recovery',
  ((details->'assistant_recovery')-'inFlightKind'-'inFlightSince'-'turnId') ||
    jsonb_build_object('revision',gen_random_uuid(),'inFlight',false)) WHERE id=fixture.id(400);
SELECT fixture.check_bool(fixture.id(402) IN (SELECT public.list_ready_orphan_plans()),true,'lost enrollment reply');
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery,uncertainToolEffect}','true') WHERE id=fixture.id(400);
SELECT fixture.hidden(402);
ROLLBACK;
-- Any execution history or definition edits withdraw permanently, including before enqueue.
SELECT fixture.birth(403); UPDATE instance_plans SET status='in_progress' WHERE id=fixture.id(403);
UPDATE instance_plans SET status='pending' WHERE id=fixture.id(403); SELECT fixture.check_bool(fixture.enqueue(403),false,'started then reset');
SELECT fixture.birth(404); SELECT fixture.check_bool(fixture.enqueue(404),true,'edit setup');
UPDATE instance_plans SET instructions='Changed' WHERE id=fixture.id(404); UPDATE instance_plans SET instructions=NULL WHERE id=fixture.id(404);
SELECT fixture.check_bool(fixture.enqueue(404),false,'definition edit then reset');
SELECT fixture.birth(405,400,'[{"id":"a","order":1,"status":"pending","checkpoint_tool_calls":1}]');
SELECT fixture.check_bool(fixture.enqueue(405),false,'dirty step'); DELETE FROM instance_plans WHERE id=fixture.id(405);
SELECT fixture.birth(406,400,'[{"id":"a","order":1,"status":"pending"},{"id":"a","order":1,"status":"pending"}]');
SELECT fixture.check_bool(fixture.enqueue(406),false,'ambiguous step'); DELETE FROM instance_plans WHERE id=fixture.id(406);
-- Successful direct Ask first settled its checkpoint, then recorded completion.
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery}',
  ((details->'assistant_recovery')-'inFlightKind') || '{"inFlight":false}') WHERE id=fixture.id(400);
BEGIN; UPDATE instance_logs SET details=jsonb_set(details,'{status}','"stopped"') WHERE id=fixture.id(400);
SELECT fixture.done(400); SELECT fixture.hidden(402); ROLLBACK;
SELECT fixture.done(400); SELECT fixture.hidden(401); SELECT fixture.hidden(403); SELECT fixture.hidden(404);
SELECT fixture.check_bool(fixture.id(402) IN (SELECT public.list_ready_orphan_plans()),true,'eligible after completion');
RESET ROLE;
BEGIN; INSERT INTO workflow_triggers(instance_id,template_plan_id,enabled) VALUES(fixture.id(40),fixture.id(401),false); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; INSERT INTO workflow_runs(instance_id,template_plan_id,status,completed_at) VALUES(fixture.id(40),fixture.id(401),'completed',now()); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; UPDATE instance_plans SET status='completed',metadata='{"workflow_template":true}' WHERE id=fixture.id(401); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; INSERT INTO requirement_status VALUES(fixture.id(40),fixture.id(90)); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; INSERT INTO requirement_archived_runner_reassignments VALUES(fixture.id(41),fixture.id(40)); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; INSERT INTO requirement_migration_retirements VALUES(fixture.id(40),fixture.id(90)); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; INSERT INTO cloud_files VALUES(fixture.id(40),fixture.id(90)); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; INSERT INTO requirements(metadata) VALUES(jsonb_build_object('runner_instance_id',fixture.id(40))); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; INSERT INTO assistant_workspaces VALUES(fixture.id(40),fixture.id(10),fixture.id(99),now()-interval '1 day'); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; INSERT INTO instance_pending_work(instance_id,site_id) VALUES(fixture.id(40),fixture.id(10)); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; UPDATE site_members SET seat=false WHERE user_id=fixture.id(2); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; UPDATE remote_instances SET user_id=fixture.id(1) WHERE id=fixture.id(40); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; UPDATE instance_plans SET status='in_progress' WHERE id=fixture.id(401); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; SELECT fixture.action(407,'{}',2,40); DELETE FROM instance_logs WHERE id=fixture.id(407); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery,waitingPlanId}',to_jsonb(fixture.id(402))) WHERE id=fixture.id(400); SELECT fixture.hidden(402); ROLLBACK;
BEGIN; UPDATE instance_logs SET details=jsonb_set(details,'{status}','"paused"') WHERE id=fixture.id(400); SELECT fixture.hidden(402); ROLLBACK;

-- Independent service sessions: winner keeps its transaction open while another
-- workflow races the same claim. The second must return null, not a replayable token.
SELECT dblink_connect('orphan',format('host=%s port=%s dbname=offline_plan_control user=%s',current_setting('unix_socket_directories'),current_setting('port'),current_user));
SELECT dblink_exec('orphan','SET ROLE service_role');
SET ROLE service_role;
BEGIN;
SELECT public.claim_ready_orphan_plan(fixture.id(402)) AS win \gset
SELECT fixture.check_bool(:'win'::jsonb- 'claim_id'=jsonb_build_object('plan_id',fixture.id(402),'instance_id',fixture.id(40),'site_id',fixture.id(10),'user_id',fixture.id(2)),true,'exact claim identity');
SELECT fixture.check_bool(v IS NULL,true,'second workflow lost') FROM dblink('orphan','SELECT public.claim_ready_orphan_plan(fixture.id(402))') t(v jsonb);
COMMIT;
SELECT dblink_disconnect('orphan');
SELECT fixture.hidden(402);
SELECT (:'win'::jsonb->>'claim_id')::uuid AS k \gset
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),:'k'),true,'active winner');
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),fixture.id(999)),false,'wrong token');
UPDATE public.instance_plans SET steps=jsonb_set(steps,'{0}',steps->0 || jsonb_build_object('status','in_progress','result',
  jsonb_build_object('assistant_execution',jsonb_build_object('version',1,'state','running','orphan_plan_claim_id',:'k')))) WHERE id=fixture.id(402);
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),:'k'),true,'own running checkpoint');
UPDATE instance_plans SET steps=jsonb_set(steps,'{0,result,assistant_execution}',(steps#>'{0,result,assistant_execution}') ||
  '{"state":"exhausted","messages":[{"role":"assistant","content":"Draft"}]}') WHERE id=fixture.id(402);
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),:'k'),true,'own durable continuation');
DO $$ BEGIN BEGIN UPDATE instance_plans SET steps=jsonb_set(steps,'{0,result,assistant_execution,orphan_plan_claim_id}',to_jsonb(fixture.id(999))) WHERE id=fixture.id(402);
 RAISE EXCEPTION 'Wrong checkpoint owner accepted'; EXCEPTION WHEN check_violation THEN NULL; END; END $$;
RESET ROLE;
BEGIN; DELETE FROM instance_logs WHERE id=fixture.id(400);
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),:'k'),false,'origin erased');
DO $$ BEGIN BEGIN UPDATE instance_plans SET steps=jsonb_set(steps,'{0,status}','"completed"') WHERE id=fixture.id(402);
 RAISE EXCEPTION 'Erasure removed checkpoint fence'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $$; ROLLBACK;
BEGIN; INSERT INTO requirement_status VALUES(fixture.id(40),fixture.id(99));
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),:'k'),false,'new requirement at checkpoint');
DO $$ BEGIN BEGIN UPDATE instance_plans SET steps=jsonb_set(steps,'{0,status}','"completed"') WHERE id=fixture.id(402);
 RAISE EXCEPTION 'Progress accepted after ownership lost'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $$; ROLLBACK;
BEGIN; UPDATE site_members SET manually_disabled=true WHERE user_id=fixture.id(2);
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),:'k'),false,'revoked grants'); ROLLBACK;
BEGIN; SELECT fixture.action(408,'{}',2,40); SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),:'k'),false,'new Ask supersedes claim'); ROLLBACK;
BEGIN; UPDATE instance_plans SET status='paused' WHERE id=fixture.id(402); UPDATE instance_plans SET status='in_progress' WHERE id=fixture.id(402);
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),:'k'),false,'manual pause retires token forever'); ROLLBACK;
SET ROLE authenticated;
DO $$ BEGIN BEGIN UPDATE instance_plans SET steps='[]' WHERE id=fixture.id(402); RAISE EXCEPTION 'Client edited running steps'; EXCEPTION WHEN insufficient_privilege THEN NULL; END; END $$;
SET ROLE service_role;
DO $$ BEGIN BEGIN UPDATE instance_plans SET instructions='Changed' WHERE id=fixture.id(402); RAISE EXCEPTION 'Definition mutated during claim'; EXCEPTION WHEN check_violation THEN NULL; END; END $$;
UPDATE public.instance_plans SET steps=jsonb_set(steps,'{0}',steps->0 || '{"status":"completed","actual_output":"Delivered","result":{"assistant_execution":null}}'),status='completed' WHERE id=fixture.id(402);
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(402),:'k'),false,'terminal'); SELECT fixture.hidden(402);
RESET ROLE;
\echo Local orphan plan admission, revocation and two-session claim race passed.
\ir orphan_scan.sql
