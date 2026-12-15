BEGIN;
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    PERFORM fixture.check_bool(has_function_privilege(r,'public.read_orphan_plan_completion(uuid,uuid,text)','execute'),r='service_role','receipt RPC');
    PERFORM fixture.check_bool(has_table_privilege(r,'assistant_plan_private.completed_orphans','INSERT,UPDATE,SELECT,DELETE'),false,'private receipts');
  END LOOP;
END $$;
INSERT INTO remote_instances(id,site_id,user_id) VALUES(fixture.id(449),fixture.id(10),fixture.id(2));
SET LOCAL ROLE service_role;
SELECT fixture.action(450,'{}',2,449);
INSERT INTO instance_plans(id,site_id,instance_id,user_id,status,metadata,steps) VALUES(fixture.id(451),fixture.id(10),fixture.id(449),fixture.id(2),'blocked',
  jsonb_build_object('orphan_plan_action_id',fixture.id(450)),'[{"id":"a","order":1,"status":"pending"}]');
UPDATE instance_plans SET status='pending' WHERE id=fixture.id(451);
SELECT fixture.check_bool(public.enqueue_ready_orphan_plan(fixture.id(451),fixture.id(10),fixture.id(449),fixture.id(2),fixture.id(450)),true,'enqueue completion fixture');
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery}',((details->'assistant_recovery')-'inFlightKind') || '{"inFlight":false}') WHERE id=fixture.id(450);
SELECT fixture.done(450);
SELECT public.claim_ready_orphan_plan(fixture.id(451))->>'claim_id' AS claim \gset
SELECT fixture.check_bool(public.read_orphan_plan_completion(fixture.id(451),:'claim','a'),false,'not completed');
UPDATE instance_plans SET steps=jsonb_set(steps,'{0}',steps->0 || jsonb_build_object('status','in_progress','result',
  jsonb_build_object('assistant_execution',jsonb_build_object('version',1,'state','exhausted','messages','[{"role":"user","content":"recover"}]'::jsonb,'orphan_plan_claim_id',:'claim')))) WHERE id=fixture.id(451);
SAVEPOINT not_completed;
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(451),:'claim','interrupted'),true,'pause before completion');
SELECT fixture.check_bool(public.read_orphan_plan_completion(fixture.id(451),:'claim','a'),false,'paused is not success');
ROLLBACK TO not_completed;
-- A before-trigger can observe the attempted completion, but its witness must
-- roll back if the existing immutability fence rejects the update later.
DO $$ BEGIN BEGIN
  UPDATE instance_plans SET status='completed', completed_at=clock_timestamp(), instructions='Changed definition',
    steps=jsonb_set(steps,'{0,status}','"completed"') WHERE id=fixture.id(451);
  RAISE EXCEPTION 'Unexpected terminal mutation';
EXCEPTION WHEN check_violation THEN NULL; END; END $$;
SELECT fixture.check_bool(public.read_orphan_plan_completion(fixture.id(451),:'claim','a'),false,'no receipt after rejected terminal transition');
UPDATE instance_plans SET status='completed',completed_at=clock_timestamp(),steps_completed=1,progress_percentage=100,
 steps=jsonb_set(steps,'{0}',steps->0 || '{"status":"completed","actual_output":"Verified result","result":{"assistant_execution":null}}') WHERE id=fixture.id(451);
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(451),:'claim'),false,'terminal claim retired');
SELECT fixture.check_bool(public.read_orphan_plan_completion(fixture.id(451),:'claim','a'),true,'lost reply confirmed, no live claim needed');
SELECT fixture.check_bool(public.read_orphan_plan_completion(fixture.id(451),:'claim','b'),false,'wrong step');
SELECT fixture.check_bool(public.read_orphan_plan_completion(fixture.id(451),fixture.id(999),'a'),false,'wrong claim');
SELECT fixture.check_bool(public.read_orphan_plan_completion(fixture.id(999),:'claim','a'),false,'wrong plan');
UPDATE instance_plans SET status='in_progress' WHERE id=fixture.id(451);
UPDATE instance_plans SET status='completed' WHERE id=fixture.id(451);
SELECT fixture.check_bool(public.read_orphan_plan_completion(fixture.id(451),:'claim','a'),false,'no success inferred from a later status change');
ROLLBACK;
\echo Local exact terminal receipt, privilege, and invalidation checks passed.
