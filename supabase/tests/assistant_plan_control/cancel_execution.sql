BEGIN;
-- Use the production trigger: it overwrites caller-supplied updated_at with
-- transaction time, including when two statements in this fixture share it.
\set timestamp_fn `sed -n '/^CREATE FUNCTION public.update_updated_at_column()/,/^\$\$;/p' ../makinari-db-scheme/bootstrap/supabase/migrations/20261027000108_qa_baseline_068.sql`
:timestamp_fn
CREATE TRIGGER update_instance_plans_updated_at BEFORE UPDATE ON public.instance_plans
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
-- Use the real wrappers and private admission rows, including the DB's role,
-- claim, current-turn and immutable evidence checks. Roll back every fixture.
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    PERFORM fixture.check_bool(has_function_privilege(r,
      'public.cancel_assistant_plan_execution_v2(uuid,uuid,uuid,uuid,uuid,uuid,text,timestamptz)','EXECUTE'),r='service_role','RPC privilege');
    PERFORM fixture.check_bool(has_function_privilege(r,
      'public.read_orphan_plan_cancellation(uuid,uuid,uuid,uuid,uuid,text)','EXECUTE'),r='service_role','witness privilege');
  END LOOP;
END $$;
CREATE FUNCTION fixture.stop_exec(i int,p int,a int,k uuid,step text,v timestamptz,u int DEFAULT 2) RETURNS jsonb
LANGUAGE sql AS $$ SELECT public.cancel_assistant_plan_execution_v2(fixture.id(p),fixture.id(10),fixture.id(i),fixture.id(u),
  fixture.id(a),k,step,v) $$;
-- fixture.id(NULL) is NULL; the runner may present exactly one kind of authority.
INSERT INTO remote_instances(id,site_id,user_id) VALUES(fixture.id(470),fixture.id(10),fixture.id(2));
INSERT INTO instance_logs(id,site_id,user_id,instance_id,log_type,trusted_user_action) VALUES(fixture.id(474),fixture.id(10),fixture.id(2),fixture.id(470),'agent_action',false);
-- Make the pre-existing non-head log visible to the independent backend.
COMMIT;
SELECT dblink_connect('cancel_owner',format('host=%s port=%s dbname=offline_plan_control user=%s',current_setting('unix_socket_directories'),current_setting('port'),current_user));
BEGIN;
SET LOCAL ROLE service_role;
SELECT fixture.action(472,'{}',2,470);
INSERT INTO instance_plans(id,site_id,instance_id,user_id,status,metadata,steps_total,steps) VALUES(fixture.id(471),fixture.id(10),fixture.id(470),fixture.id(2),
  'blocked',jsonb_build_object('assistant_cancel_birth',fixture.id(472)),2,'[{"id":"this","order":1,"status":"pending"},{"id":"later","order":2,"status":"pending"}]');
UPDATE instance_plans SET status='pending' WHERE id=fixture.id(471);
SELECT fixture.check_bool((SELECT NOT metadata ? 'assistant_cancel_birth' FROM instance_plans WHERE id=fixture.id(471)),true,'origin never public');
SELECT fixture.outcome(fixture.cmd(472,'start',471,2,470),'start_requested',471);
UPDATE instance_plans SET steps=jsonb_set(steps,'{0}',steps->0 || jsonb_build_object('status','in_progress','started_at',now(),'completed_at',null,
  'error_message',null,'metadata','{}'::jsonb,'updated_at',now(),'result',jsonb_build_object('assistant_execution',
  jsonb_build_object('version',1,'resultContractVersion',2,'state','running','plan_control_action_id',fixture.id(472))))) WHERE id=fixture.id(471);
COMMIT;
BEGIN;
SET LOCAL ROLE service_role;
SELECT updated_at AS v,steps AS before_steps FROM instance_plans WHERE id=fixture.id(471) \gset
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v')=jsonb_build_object('outcome','denied','plan_id',fixture.id(471),
  'execution_id',fixture.id(472),'step_id','this'),true,'valid collaborator start insufficient for cancellation');
SELECT fixture.check_bool((SELECT steps=:'before_steps'::jsonb AND updated_at=:'v' AND status='in_progress' FROM instance_plans
  WHERE id=fixture.id(471)),true,'denied did not consume evidence or stop work');
RESET ROLE;
UPDATE site_members SET role='admin' WHERE id=fixture.id(8);
SET LOCAL ROLE service_role;
COMMIT;
SET ROLE service_role;
SELECT dblink_exec('cancel_owner','SET lock_timeout TO 1000');
SELECT dblink_exec('cancel_owner','BEGIN');
SELECT dblink_exec('cancel_owner',$q$UPDATE public.instance_logs SET tool_args=jsonb_build_object('requirement_id',fixture.id(472)) WHERE id=fixture.id(474)$q$);
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v')->>'outcome'='conflict',true,'ownership update in flight');
SELECT dblink_exec('cancel_owner','ROLLBACK');
SELECT dblink_disconnect('cancel_owner');
BEGIN;
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v',1)->>'outcome'='conflict',true,'wrong actor');
SELECT fixture.check_bool(fixture.stop_exec(470,471,473,NULL,'this',:'v')->>'outcome'='conflict',true,'wrong action');
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'later',:'v')->>'outcome'='conflict',true,'wrong step');
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v'::timestamptz-interval '1 microsecond')->>'outcome'='conflict',true,'stale CAS');
SAVEPOINT manual_start;
DO $$ BEGIN
  BEGIN UPDATE instance_plans SET status='cancelled' WHERE id=fixture.id(471); RAISE EXCEPTION 'Legacy cancellation accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN UPDATE instance_plans SET steps=jsonb_set(steps,'{0,status}','"cancelled"') WHERE id=fixture.id(471); RAISE EXCEPTION 'Legacy step cancellation accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
UPDATE instance_plans SET steps=jsonb_set(steps,'{0,result,assistant_execution,uncertainToolEffect}','true') WHERE id=fixture.id(471);
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v')->>'outcome'='conflict',true,'unknown active effect');
ROLLBACK TO manual_start;
-- Editing/restoring an identical-looking checkpoint never restores eligibility, even at the same transaction timestamp.
UPDATE instance_plans SET steps=:'before_steps'::jsonb WHERE id=fixture.id(471);
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v')->>'outcome'='conflict',true,'stale provenance after edit');
ROLLBACK TO manual_start;
UPDATE instance_logs SET tool_args=jsonb_build_object('requirement_id',fixture.id(472)) WHERE id=fixture.id(474);
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v')->>'outcome'='conflict',true,'requirement owner conflict');
ROLLBACK TO manual_start;
RESET ROLE;
INSERT INTO workflow_runs(instance_id,run_plan_id,status) VALUES(fixture.id(20),fixture.id(471),'completed');
SET LOCAL ROLE service_role;
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v')->>'outcome'='conflict',true,'existing foreign-instance workflow relation');
ROLLBACK TO manual_start;
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v')->>'outcome'='cancelled',true,'authorized manual first report');
SELECT fixture.check_bool((SELECT status='cancelled' AND steps#>>'{0,status}'='cancelled' AND steps#>>'{1,status}'='cancelled'
  AND steps#>'{0,result}'='null' AND completion_reason='Cancelled before any step operation.' FROM instance_plans WHERE id=fixture.id(471)),true,'fixed public terminal projection');
SELECT fixture.check_bool(fixture.stop_exec(470,471,472,NULL,'this',:'v')->>'outcome'='conflict',true,'no second cancellation');
SELECT fixture.check_bool(public.read_orphan_plan_cancellation(fixture.id(471),fixture.id(10),fixture.id(470),fixture.id(2),fixture.id(472),'this'),false,'manual cancel is not an orphan receipt');
DO $$ BEGIN
  BEGIN UPDATE instance_plans SET steps='[]' WHERE id=fixture.id(471); RAISE EXCEPTION 'Cancellation evidence replaced'; EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN UPDATE instance_plans SET status='in_progress' WHERE id=fixture.id(471); RAISE EXCEPTION 'Cancellation revived'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;

-- The same cancellation path must use the creating actor's current authority,
-- not the cron service principal. The guarded status-only release is not enough.
RESET ROLE;
INSERT INTO remote_instances(id,site_id,user_id) VALUES(fixture.id(475),fixture.id(10),fixture.id(2));
SET LOCAL ROLE service_role;
SELECT fixture.action(476,'{}',2,475);
INSERT INTO instance_plans(id,site_id,instance_id,user_id,status,metadata,steps_total,steps) VALUES(fixture.id(477),fixture.id(10),fixture.id(475),fixture.id(2),
  'blocked',jsonb_build_object('orphan_plan_action_id',fixture.id(476)),2,'[{"id":"first","order":1,"status":"pending"},{"id":"next","order":2,"status":"pending"}]');
UPDATE instance_plans SET status='pending' WHERE id=fixture.id(477);
SELECT fixture.check_bool(public.enqueue_ready_orphan_plan(fixture.id(477),fixture.id(10),fixture.id(475),fixture.id(2),fixture.id(476)),true,'enqueue');
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery}',((details->'assistant_recovery')-'inFlightKind') || '{"inFlight":false}') WHERE id=fixture.id(476);
SELECT fixture.done(476);
SELECT public.claim_ready_orphan_plan(fixture.id(477))->>'claim_id' AS claim \gset
SELECT jsonb_build_object('version',1,'resultContractVersion',2,'state','exhausted','messages',jsonb_build_array(jsonb_build_object('role','user','content','Current step')),
  'turns',0,'orphan_plan_claim_id',:'claim') AS cp \gset
UPDATE instance_plans SET steps=jsonb_set(steps,'{0}',steps->0 || jsonb_build_object('status','in_progress','result',
  jsonb_build_object('assistant_execution',:'cp'::jsonb))) WHERE id=fixture.id(477);
SELECT updated_at AS v FROM instance_plans WHERE id=fixture.id(477) \gset
SELECT fixture.check_bool(fixture.stop_exec(475,477,NULL,fixture.id(999),'first',:'v')->>'outcome'='conflict',true,'wrong orphan claim');
SELECT fixture.check_bool(fixture.stop_exec(475,477,476,:'claim','first',:'v')->>'outcome'='conflict',true,'ambiguous execution identity');
SAVEPOINT running_orphan;
SELECT fixture.check_bool(public.read_orphan_plan_cancellation(fixture.id(477),fixture.id(10),fixture.id(475),fixture.id(2),:'claim','first'),false,'no witness before cancellation');
RESET ROLE; UPDATE site_members SET role='collaborator' WHERE id=fixture.id(8); SET LOCAL ROLE service_role;
SELECT fixture.check_bool(fixture.stop_exec(475,477,NULL,:'claim','first',:'v')->>'outcome'='denied',true,'claim does not grant cancel privilege');
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(477),:'claim'),true,'denied orphan still active');
ROLLBACK TO running_orphan;
UPDATE instance_plans SET steps=jsonb_set(steps,'{0,result,assistant_execution}',:'cp'::jsonb || '{"state":"running","billingUnconfirmed":true}') WHERE id=fixture.id(477);
SELECT fixture.check_bool(fixture.stop_exec(475,477,NULL,:'claim','first',updated_at)->>'outcome'='conflict',true,'do not clear uncertain debit') FROM instance_plans WHERE id=fixture.id(477);
ROLLBACK TO running_orphan;
UPDATE instance_plans SET steps=jsonb_set(steps,'{0,result,assistant_execution}',:'cp'::jsonb || jsonb_build_object('state','running','effectGateId',gen_random_uuid())) WHERE id=fixture.id(477);
SELECT fixture.check_bool(fixture.stop_exec(475,477,NULL,:'claim','first',updated_at)->>'outcome'='conflict',true,'pre-dispatch gate never settlement') FROM instance_plans WHERE id=fixture.id(477);
ROLLBACK TO running_orphan;
SELECT fixture.check_bool(fixture.stop_exec(475,477,NULL,:'claim','first',:'v')->>'outcome'='cancelled',true,'cancel read-only orphan execution');
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(477),:'claim'),false,'cancellation retired claim');
SELECT fixture.check_bool(public.read_orphan_plan_completion(fixture.id(477),:'claim','first'),false,'not completion');
SELECT fixture.check_bool(public.read_orphan_plan_cancellation(fixture.id(477),fixture.id(10),fixture.id(475),fixture.id(2),:'claim','first'),true,'exact retired claim/step');
SELECT fixture.check_bool(public.read_orphan_plan_cancellation(fixture.id(p),fixture.id(s),fixture.id(i),fixture.id(u),k,st),false,'wrong cancellation scope')
  FROM (VALUES (479,10,475,2,:'claim'::uuid,'first'),(477,11,475,2,:'claim','first'),(477,10,470,2,:'claim','first'),
    (477,10,475,1,:'claim','first'),(477,10,475,2,fixture.id(476),'first'),(477,10,475,2,:'claim','next')) bad(p,s,i,u,k,st);
SELECT fixture.check_bool((SELECT status='cancelled' AND steps#>>'{0,status}'='cancelled' AND steps#>>'{1,status}'='cancelled'
  AND steps#>'{0,result}'='null' AND steps::text NOT LIKE '%Current step%' FROM instance_plans WHERE id=fixture.id(477)),true,'all unfinished cancelled');
-- A completely valid public shape and new start receipt on an old or ordinary
-- draft still cannot generate the private, uninterrupted birth witness.
RESET ROLE;
INSERT INTO remote_instances(id,site_id,user_id) VALUES(fixture.id(481),fixture.id(10),fixture.id(1));
SET LOCAL ROLE service_role;
INSERT INTO instance_plans(id,instance_id,site_id,user_id,status,metadata,steps) VALUES(fixture.id(482),fixture.id(481),fixture.id(10),fixture.id(1),'pending',
  '{"assistant_cancel_protocol":2}','[{"id":"first","order":1,"status":"pending"}]');
SELECT fixture.action(483,'{}',1,481);
SELECT fixture.outcome(fixture.cmd(483,'start',482,1,481),'start_requested',482);
UPDATE instance_plans SET steps=jsonb_set(steps,'{0}',steps->0 || jsonb_build_object('status','in_progress','result',jsonb_build_object('assistant_execution',
  jsonb_build_object('version',1,'resultContractVersion',2,'plan_control_action_id',fixture.id(483),'state','running')))) WHERE id=fixture.id(482);
SELECT fixture.check_bool(fixture.stop_exec(481,482,483,NULL,'first',updated_at,1)->>'outcome'='conflict',true,'ordinary draft never eligible') FROM instance_plans WHERE id=fixture.id(482);
SET LOCAL ROLE authenticated;
SELECT fixture.check_bool((SELECT steps#>'{0,result}'='null' AND steps::text NOT LIKE '%Current step%' FROM instance_plans WHERE id=fixture.id(477)),true,'plan reader sees no transcript');
RESET ROLE;
SELECT fixture.check_bool(to_regprocedure('public.cancel_assistant_plan_execution(uuid,uuid,uuid,uuid,uuid,uuid,text,timestamptz,text)') IS NULL,true,'no v1 for old executors');
SELECT fixture.check_bool(has_table_privilege(r,'assistant_plan_private.first_turn_candidates','INSERT,UPDATE,SELECT,DELETE'),false,'private candidate')
  FROM unnest(ARRAY['anon','authenticated','service_role']) r;
ROLLBACK;
\echo Local runner cancellation authorization, stale-revision denial and terminal evidence checks passed.
