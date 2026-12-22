-- Reproduce a paused manual start with a consumed v2 Records checkpoint.
-- The old action and new cancellation must be different real admissions.
BEGIN;
INSERT INTO remote_instances(id,site_id,user_id,status) VALUES(fixture.id(510),fixture.id(10),fixture.id(1),'running');
INSERT INTO instance_plans(id,site_id,user_id,instance_id,status,steps_completed,steps_total,steps)
  VALUES(fixture.id(511),fixture.id(10),fixture.id(1),fixture.id(510),'paused',2,3,
    '[{"id":"one","status":"completed","actual_output":"kept"},{"id":"two","status":"completed"},{"id":"three","status":"pending"}]');
SET LOCAL ROLE service_role;
SELECT fixture.action(512,'{}',1,510);
SELECT fixture.outcome(fixture.cmd(512,'start',511,1,510),'start_requested',511);
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery,inFlightKind}','"plan"') WHERE id=fixture.id(512);
UPDATE instance_plans SET steps=jsonb_set(steps,'{2}',jsonb_build_object('id','three','status','in_progress','actual_output','partial',
  'result',jsonb_build_object('assistant_execution',jsonb_build_object('version',1,'state','running','resultContractVersion',2,
    'plan_control_action_id',fixture.id(512))))) WHERE id=fixture.id(511);
UPDATE instance_plans SET status='paused' WHERE id=fixture.id(511);
UPDATE instance_logs SET details=jsonb_set(details,'{status}','"paused"') WHERE id=fixture.id(512);
SELECT fixture.action(513,'{}',1,510);
SELECT fixture.outcome(fixture.cmd(513,'start',511,1,510),'busy');
SELECT fixture.done(513);
SELECT fixture.action(514,'{}',1,510);
RESET ROLE;
SAVEPOINT held;
-- Never infer that an active owner has stopped from the age of its checkpoint.
UPDATE assistant_plan_private.receipts SET outcome='start_requested' WHERE action_id=fixture.id(512);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
UPDATE instance_logs SET details=jsonb_set(details,'{status}','"completed"') WHERE id=fixture.id(512);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
UPDATE instance_plans SET completion_reason='insufficient_credits' WHERE id=fixture.id(511);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
INSERT INTO workflow_triggers(instance_id,template_plan_id,enabled) VALUES(fixture.id(510),fixture.id(511),false);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'denied');
ROLLBACK TO held;
-- Simulate unrecognized legacy data before establishing the paused fence.
DELETE FROM assistant_plan_private.bindings WHERE plan_id=fixture.id(511);
UPDATE instance_plans SET steps=jsonb_set(steps,'{2,result,assistant_execution,uncertainToolEffect}','true') WHERE id=fixture.id(511);
INSERT INTO assistant_plan_private.bindings(plan_id,action_id,status) VALUES(fixture.id(511),fixture.id(512),'paused');
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
-- The old paused Ask is not a UI cancellation grant.
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  BEGIN PERFORM public.cancel_quiescent_instance_plan(fixture.id(511),fixture.id(510)); RAISE EXCEPTION 'UI accepted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
END $$;
ROLLBACK TO held;
-- A public pause without its protected binding/retired owner is insufficient.
DELETE FROM assistant_plan_private.bindings WHERE plan_id=fixture.id(511);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
UPDATE assistant_plan_private.bindings SET action_id=fixture.id(513) WHERE plan_id=fixture.id(511);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
INSERT INTO assistant_workspaces VALUES(fixture.id(510),fixture.id(10),gen_random_uuid(),now()-interval '1 day');
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
INSERT INTO instance_pending_work(instance_id,site_id) VALUES(fixture.id(510),fixture.id(10));
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
INSERT INTO instance_nodes(instance_id,status) VALUES(fixture.id(510),'running');
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
INSERT INTO instance_plans(id,site_id,user_id,instance_id,status,steps) VALUES(fixture.id(515),fixture.id(10),fixture.id(1),fixture.id(510),'pending','[]');
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
DELETE FROM assistant_plan_private.receipts WHERE action_id=fixture.id(512);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
ROLLBACK TO held;
-- An earlier busy decision is immutable even after its blocker goes away.
UPDATE remote_instances SET provider_instance_id='active' WHERE id=fixture.id(510);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
RESET ROLE;
UPDATE remote_instances SET provider_instance_id=NULL WHERE id=fixture.id(510);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(514,'cancel',511,1,510),'busy');
SELECT fixture.done(514);
SELECT fixture.action(516,'{}',1,510);
SELECT steps AS evidence FROM instance_plans WHERE id=fixture.id(511) \gset
SAVEPOINT current_pause;
SELECT fixture.outcome(fixture.cmd(516,'cancel',511,1,510),'cancelled',511);
ROLLBACK TO current_pause;
-- Legacy rows predate the pause-reason trigger.
UPDATE instance_plans SET completion_reason=NULL WHERE id=fixture.id(511);
SELECT fixture.outcome(fixture.cmd(516,'cancel',511,1,510),'cancelled',511);
SELECT fixture.outcome(fixture.cmd(516,'cancel',511,1,510),'cancelled',511);
SELECT fixture.outcome(fixture.read(516,1,510),'cancelled',511);
SELECT fixture.check_bool(status='cancelled' AND steps_completed=2 AND steps_total=3
  AND steps->0=:'evidence'::jsonb->0 AND steps->1=:'evidence'::jsonb->1 AND steps#>>'{2,status}'='cancelled'
  AND (steps->2)-ARRAY['status','cancelled_at','cancellation_reason']=(:'evidence'::jsonb->2)-'status',true,'preserve all evidence')
  FROM instance_plans WHERE id=fixture.id(511);
DO $$ BEGIN
  BEGIN UPDATE instance_plans SET status='in_progress' WHERE id=fixture.id(511); RAISE EXCEPTION 'revived'; EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN UPDATE instance_plans SET steps='[]' WHERE id=fixture.id(511); RAISE EXCEPTION 'overwritten'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
SELECT fixture.done(516); SELECT fixture.action(517,'{}',1,510);
SELECT fixture.outcome(fixture.cmd(517,'cancel',511,1,510),'already_cancelled',511);
SELECT fixture.done(517); SELECT fixture.action(518,'{}',1,510);
SELECT fixture.outcome(fixture.cmd(518,'start',511,1,510),'not_runnable');
SELECT fixture.done(518); SELECT fixture.action(519,'{}',1,510);
INSERT INTO instance_plans(id,site_id,user_id,instance_id,status,steps) VALUES(fixture.id(520),fixture.id(10),fixture.id(1),fixture.id(510),'pending','[{"id":"new","status":"pending"}]');
SAVEPOINT terminal;
RESET ROLE;
DELETE FROM assistant_plan_private.bindings WHERE plan_id=fixture.id(511);
SET LOCAL ROLE service_role;
SELECT fixture.outcome(fixture.cmd(519,'start',520,1,510),'busy');
ROLLBACK TO terminal;
SELECT fixture.outcome(fixture.cmd(519,'start',520,1,510),'start_requested',520);
ROLLBACK;
\echo Local retired manual Ask: cancel only, exact scope, preserved evidence and new plan start passed.