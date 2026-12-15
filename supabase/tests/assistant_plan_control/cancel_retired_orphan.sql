BEGIN;
SELECT fixture.check_bool(to_jsonb(p)=to_jsonb(w),true,'unchanged wrapper OID, body, config, owner and ACL')
FROM pg_proc p JOIN cancel_wrapper_before w USING(oid);
INSERT INTO remote_instances(id,site_id,user_id,status) VALUES(fixture.id(460),fixture.id(10),fixture.id(1),'running');
CREATE FUNCTION fixture.fresh_orphan(n int,a int) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  PERFORM fixture.action(a,'{}',1,460);
  INSERT INTO public.instance_plans(id,site_id,instance_id,user_id,status,metadata,steps)
    VALUES(fixture.id(n),fixture.id(10),fixture.id(460),fixture.id(1),'blocked',jsonb_build_object('orphan_plan_action_id',fixture.id(a)),
      '[{"id":"work","order":1,"status":"pending"}]');
  UPDATE public.instance_plans SET status='pending' WHERE id=fixture.id(n);
  IF NOT public.enqueue_ready_orphan_plan(fixture.id(n),fixture.id(10),fixture.id(460),fixture.id(1),fixture.id(a)) THEN RETURN false; END IF;
  UPDATE public.instance_logs SET details=jsonb_set(details,'{assistant_recovery}',((details->'assistant_recovery')-'inFlightKind') || '{"inFlight":false}') WHERE id=fixture.id(a);
  PERFORM fixture.done(a); RETURN true;
END $$;
SET LOCAL ROLE service_role;
SELECT fixture.check_bool(fixture.fresh_orphan(462,461),true,'enqueue');
SELECT public.claim_ready_orphan_plan(fixture.id(462))->>'claim_id' AS token \gset
SELECT jsonb_build_object('version',1,'state','running','resultContractVersion',2,'turns',2,'orphan_plan_claim_id',:'token',
  'messages','[{"role":"user","content":"Test"}]'::jsonb) AS cp \gset
RESET ROLE;
SELECT fixture.check_bool(assistant_plan_private.retired_checkpoint(jsonb_build_object('result',jsonb_build_object('assistant_execution',:'cp'::jsonb))),true,'legacy checkpoint');
SELECT fixture.check_bool(assistant_plan_private.retired_checkpoint(jsonb_build_object('result',jsonb_build_object('assistant_execution',:'cp'::jsonb || '{"effectGateId":null}'))),false,'malformed gate');
SELECT (:'cp'::jsonb || jsonb_build_object('effectGateId',gen_random_uuid())) AS cp \gset
SET LOCAL ROLE service_role;
UPDATE instance_plans SET steps=jsonb_set(steps,'{0}',steps->0 || jsonb_build_object('status','in_progress','result',jsonb_build_object('assistant_execution',:'cp'::jsonb))) WHERE id=fixture.id(462);
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(462),:'token','reconciliation_required'),true,'private stop retires exact claim');
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(462),:'token'),false,'retired');
RESET ROLE;
SAVEPOINT pause;
-- No protected marker, no exception. A public reason or orphan-looking JSON is insufficient.
DELETE FROM assistant_plan_private.bindings WHERE plan_id=fixture.id(462);
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM public.cancel_quiescent_instance_plan(fixture.id(462),fixture.id(460)); RAISE EXCEPTION 'public marker alone accepted'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END $$;
ROLLBACK TO pause;
SET LOCAL ROLE authenticated;
DO $$ DECLARE g text; BEGIN
  FOREACH g IN ARRAY ARRAY['location','parent'] LOOP
    PERFORM set_config('fixture.deny',g,true);
    BEGIN PERFORM public.cancel_quiescent_instance_plan(fixture.id(462),fixture.id(460)); RAISE EXCEPTION 'wrapper guard bypass: %',g; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  PERFORM set_config('fixture.deny','',true); PERFORM set_config('fixture.site_role','collaborator',true);
  BEGIN PERFORM public.cancel_quiescent_instance_plan(fixture.id(462),fixture.id(460)); RAISE EXCEPTION 'owner check bypass'; EXCEPTION WHEN SQLSTATE 'PT403' THEN NULL; END;
END $$;
ROLLBACK TO pause;
INSERT INTO assistant_workspaces VALUES(fixture.id(460),fixture.id(10),gen_random_uuid(),now()-interval '1 day');
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM public.cancel_quiescent_instance_plan(fixture.id(462),fixture.id(460)); RAISE EXCEPTION 'expired lease ignored'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END $$;
ROLLBACK TO pause;
INSERT INTO instance_pending_work(instance_id,site_id) VALUES(fixture.id(460),fixture.id(10));
SET LOCAL ROLE service_role; SELECT fixture.action(463,'{}',1,460);
SELECT fixture.outcome(fixture.cmd(463,'cancel',462,1,460),'busy');
ROLLBACK TO pause;
INSERT INTO instance_nodes(instance_id,status) VALUES(fixture.id(460),'active');
SET LOCAL ROLE service_role; SELECT fixture.action(463,'{}',1,460);
SELECT fixture.outcome(fixture.cmd(463,'cancel',462,1,460),'busy');
ROLLBACK TO pause;
UPDATE remote_instances SET provider_instance_id='fixture' WHERE id=fixture.id(460);
SET LOCAL ROLE service_role; SELECT fixture.action(463,'{}',1,460);
SELECT fixture.outcome(fixture.cmd(463,'cancel',462,1,460),'busy');
ROLLBACK TO pause;
SET LOCAL ROLE authenticated;
DO $$ BEGIN UPDATE instance_plans SET status='cancelled',steps='[]',completion_reason='Cancelled by project manager' WHERE id=fixture.id(462);
  RAISE EXCEPTION 'browser direct transition accepted'; EXCEPTION WHEN check_violation THEN NULL; END $$;
ROLLBACK TO pause;
SET LOCAL ROLE service_role; SELECT fixture.action(463,'{}',1,460);
SELECT fixture.outcome(fixture.cmd(463,'start',462,1,460),'busy');
ROLLBACK TO pause;
SET LOCAL ROLE service_role; SELECT fixture.action(463,'{}',1,460);
SET LOCAL ROLE authenticated;
DO $$ BEGIN PERFORM public.cancel_quiescent_instance_plan(fixture.id(462),fixture.id(460)); RAISE EXCEPTION 'live Ask ignored'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END $$;
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(463,'cancel',462,1,460),'cancelled',462);
SELECT fixture.outcome(fixture.cmd(463,'cancel',462,1,460),'cancelled',462);
SELECT fixture.check_bool((SELECT steps#>'{0,result,assistant_execution}'=:'cp'::jsonb FROM instance_plans WHERE id=fixture.id(462)),true,'Ask kept evidence');
SELECT fixture.done(463);
SELECT fixture.check_bool(fixture.fresh_orphan(465,464),true,'new orphan enqueue despite cancelled history');
SELECT fixture.check_bool(public.claim_ready_orphan_plan(fixture.id(465)) IS NOT NULL,true,'new orphan claim');
ROLLBACK TO pause;
SET LOCAL ROLE authenticated;
SELECT fixture.check_bool(public.cancel_quiescent_instance_plan(fixture.id(462),fixture.id(460))=
  jsonb_build_object('plan_id',fixture.id(462),'instance_id',fixture.id(460),'status','cancelled','steps_cancelled',1),true,'wrapped UI cancellation');
SELECT fixture.check_bool((SELECT status='cancelled' AND steps#>>'{0,status}'='cancelled' AND steps#>'{0,result,assistant_execution}'=:'cp'::jsonb
  FROM instance_plans WHERE id=fixture.id(462)),true,'UI kept evidence');
SET LOCAL ROLE service_role;
DO $$ BEGIN
  BEGIN UPDATE instance_plans SET steps='[]' WHERE id=fixture.id(462); RAISE EXCEPTION 'delayed checkpoint accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN UPDATE instance_plans SET status='in_progress' WHERE id=fixture.id(462); RAISE EXCEPTION 'delayed revival accepted'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
INSERT INTO instance_plans(id,site_id,instance_id,user_id,status,steps) VALUES(fixture.id(467),fixture.id(10),fixture.id(460),fixture.id(1),'pending','[{"id":"fresh","status":"pending"}]');
SELECT fixture.action(466,'{}',1,460);
SAVEPOINT before_start;
RESET ROLE; DELETE FROM assistant_plan_private.bindings WHERE plan_id=fixture.id(462);
SET LOCAL ROLE service_role; SELECT fixture.outcome(fixture.cmd(466,'start',467,1,460),'busy');
ROLLBACK TO before_start;
SELECT fixture.outcome(fixture.cmd(466,'start',467,1,460),'start_requested',467);
SELECT fixture.outcome(fixture.read(466,1,460),'start_requested',467);
ROLLBACK;
\echo Local retired pause: wrapped UI + Ask cancel, authority, immutable history, late writes and both subsequent starts passed.