-- Browser CRUD must not admit an Ask turn, transplant its protected identity, or create a receipt.
BEGIN;
SET ROLE authenticated;
DO $$ BEGIN
  BEGIN PERFORM fixture.cmd(200,'start'); RAISE EXCEPTION 'Browser called control'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM fixture.read(200); RAISE EXCEPTION 'Browser read a receipt'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM fixture.action(200); RAISE EXCEPTION 'Browser forged keyed admission'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN INSERT INTO assistant_plan_private.bindings VALUES (fixture.id(30),fixture.id(200),'in_progress'); RAISE EXCEPTION 'Browser forged binding'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
-- No producer marker, private submission reservation, or server head: even a plausible-looking row is inert.
INSERT INTO instance_logs(id,instance_id,site_id,user_id,details) VALUES(fixture.id(200),fixture.id(20),fixture.id(10),fixture.id(1),
  '{"status":"running","execution_mode":"direct","prompt_source":"assistant_route","plan_control_receipt":{"outcome":"start_requested"}}');
SET ROLE service_role;
SELECT fixture.outcome(fixture.cmd(200,'start'),'denied'); DELETE FROM instance_logs WHERE id=fixture.id(200);
INSERT INTO instance_logs(id,instance_id,site_id,user_id,details) VALUES(fixture.id(201),fixture.id(20),fixture.id(10),fixture.id(1),'{}');
SET ROLE authenticated;
DO $$ BEGIN
  BEGIN UPDATE instance_logs SET details=jsonb_set(details,'{plan_control_session}','true') WHERE id=fixture.id(201); RAISE EXCEPTION 'Grant after admission'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
SET ROLE service_role;
SELECT fixture.outcome(fixture.cmd(201,'start'),'denied'); SELECT fixture.done(201); SELECT fixture.action(202);
SET ROLE authenticated;
DO $$ BEGIN
  BEGIN UPDATE instance_logs SET user_id=fixture.id(2) WHERE id=fixture.id(202); RAISE EXCEPTION 'Transplanted action'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE instance_logs SET details=jsonb_set(details,'{status}','"stopped"') WHERE id=fixture.id(202);
  BEGIN UPDATE instance_logs SET details=jsonb_set(details,'{status}','"running"') WHERE id=fixture.id(202); RAISE EXCEPTION 'Reactivated action'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
SET ROLE service_role;
SELECT fixture.outcome(fixture.cmd(202,'start'),'denied'); SELECT fixture.action(203);
SELECT fixture.outcome(fixture.cmd(203,'start',32),'denied'); SELECT fixture.outcome(fixture.cmd(203,'start',30),'conflict');
SELECT fixture.done(203); SELECT fixture.action(204); SELECT fixture.outcome(fixture.cmd(204,'start'),'start_requested',30);
SELECT fixture.outcome(fixture.read(204,2),NULL); SELECT fixture.outcome(fixture.read(204,1,21),NULL);
SELECT fixture.outcome(public.control_assistant_instance_plan(fixture.id(11),fixture.id(20),fixture.id(1),fixture.id(204),fixture.id(30),'start'),'denied');
SELECT fixture.done(204); SELECT fixture.action(205); DELETE FROM instance_logs WHERE id=fixture.id(205);
-- Simulate a stale server status write. Erasing the newer action NEVER revives the old start.
UPDATE instance_logs SET details=jsonb_set(details,'{status}','"running"') WHERE id=fixture.id(204);
SELECT fixture.outcome(fixture.read(204),NULL); SELECT fixture.outcome(fixture.cmd(204,'start'),'denied');
ROLLBACK;

BEGIN;
SET ROLE service_role;
SELECT fixture.action(207,'{}',2,21);
SELECT fixture.outcome(fixture.cmd(207,'cancel',32,2,21),'denied');
SELECT fixture.outcome(fixture.cmd(207,'start',32,2,21),'conflict'); SELECT fixture.done(207);
SELECT fixture.action(208,'{}',2,21); SELECT fixture.outcome(fixture.cmd(208,'start',32,2,21),'start_requested',32);
RESET ROLE;
UPDATE site_members SET seat=false; SELECT fixture.outcome(fixture.read(208,2,21),NULL);
UPDATE site_members SET seat=true, role='marketing'; SELECT fixture.outcome(fixture.read(208,2,21),NULL);
UPDATE site_members SET role='collaborator',blocked_screens='{aiWorkspace}'; SELECT fixture.outcome(fixture.read(208,2,21),NULL);
UPDATE site_members SET blocked_screens='{}'; INSERT INTO site_member_location_restrictions VALUES(fixture.id(10),fixture.id(8));
SELECT fixture.outcome(fixture.read(208,2,21),NULL); DELETE FROM site_member_location_restrictions;
UPDATE auth.users SET banned_until='infinity' WHERE id=fixture.id(2); SELECT fixture.outcome(fixture.read(208,2,21),NULL);
UPDATE auth.users SET banned_until=NULL WHERE id=fixture.id(2); UPDATE sites SET archived_at=now() WHERE id=fixture.id(10);
SELECT fixture.outcome(fixture.read(208,2,21),NULL); UPDATE sites SET archived_at=NULL;
SELECT fixture.done(208); SELECT fixture.action(209,'{}',2,21); UPDATE site_members SET role='admin';
SELECT fixture.outcome(fixture.cmd(209,'cancel',32,2,21),'cancelled',32);
ROLLBACK;

-- Receipts and stopped-plan fences must survive stale replacements and log deletion respectively.
BEGIN;
SET ROLE service_role;
SELECT fixture.action(215); SELECT fixture.outcome(fixture.cmd(215,'start'),'start_requested',30);
UPDATE instance_logs SET details=jsonb_set(details,'{status}','"cancelled"') WHERE id=fixture.id(215);
UPDATE instance_logs SET details=jsonb_set(details,'{status}','"running"') WHERE id=fixture.id(215);
SELECT fixture.outcome(fixture.read(215),'conflict'); SELECT fixture.outcome(fixture.cmd(215,'start'),'conflict');
SELECT fixture.done(215); SELECT fixture.action(216); SELECT fixture.outcome(fixture.cmd(216,'pause'),'paused',30);
DELETE FROM instance_logs WHERE id=fixture.id(216);
DO $$ BEGIN
  BEGIN UPDATE instance_plans SET status='in_progress' WHERE id=fixture.id(30); RAISE EXCEPTION 'Deleting action unlocked plan'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
ROLLBACK;

-- Roll back each perturbation: use fresh control admission, never clear the attempt receipt.
BEGIN;
SELECT fixture.action(220);
DO $$ DECLARE change text; status text; BEGIN
  FOR change,status IN SELECT * FROM (VALUES
    ('UPDATE instance_plans SET metadata='' {"workflow_template":true}'' WHERE id=fixture.id(30)','denied'),
    ('UPDATE instance_plans SET metadata='' {"managed":true}'' WHERE id=fixture.id(30)','denied'),
    ('INSERT INTO requirements(metadata) VALUES(jsonb_build_object(''runner_instance_id'',fixture.id(20)))','denied'),
    ('INSERT INTO requirement_status VALUES(fixture.id(20),fixture.id(444))','denied'),
    ('UPDATE instance_plans SET metadata='' {"requirement_id":"malformed"}'' WHERE id=fixture.id(30)','denied'),
    ('INSERT INTO workflow_runs(instance_id,run_plan_id,status) VALUES(fixture.id(20),fixture.id(30),''completed'')','denied'),
    ('INSERT INTO workflow_triggers(instance_id,template_plan_id,enabled) VALUES(fixture.id(20),fixture.id(30),false)','denied'),
    ('INSERT INTO workflow_triggers(instance_id,enabled) VALUES(fixture.id(20),true)','denied'),
    ('UPDATE remote_instances SET is_archived=true','denied'),
    ('UPDATE remote_instances SET provider_instance_id=''holder''','busy'),
    ('INSERT INTO assistant_workspaces VALUES(fixture.id(20),fixture.id(10),gen_random_uuid(),now()-interval ''1 hour'')','busy'),
    ('INSERT INTO instance_nodes(instance_id,status) VALUES(fixture.id(20),''running'')','busy'),
    ('UPDATE instance_plans SET steps=''[{"id":"orphan","status":"in_progress"}]''','busy'),
    ('UPDATE instance_plans SET steps=''[{"id":"x","status":"pending","result":{"assistant_execution":{"state":"running"}}}]''','busy'),
    ('UPDATE instance_plans SET steps=''[{"id":"x","status":"in_progress","result":{"assistant_execution":{"state":"exhausted","version":1,"messages":[]}}}]''','busy'),
    ('UPDATE instance_plans SET steps=jsonb_set(steps,''{0,result,assistant_execution,state}'',''"running"'')','busy'),
    ('UPDATE instance_plans SET steps=jsonb_set(steps,''{0,result,assistant_execution,messages}'',''[]'')','busy'),
    ('UPDATE instance_plans SET steps=jsonb_set(steps,''{0,result,assistant_execution,inFlight}'',''true'')','busy'),
    ('UPDATE instance_plans SET steps=jsonb_set(steps,''{0,result,assistant_execution,uncertainToolEffect}'',''true'')','busy'),
    ('UPDATE instance_plans SET steps=''[{"id":"b","status":"completed"}]''','not_runnable'),
    ('UPDATE instance_plans SET steps=''[{"id":"b","status":"pending"},{"id":"b","status":"pending"}]''','not_runnable'),
    ('UPDATE instance_plans SET steps=''{}'' WHERE id=fixture.id(30)','not_runnable'),
    ('UPDATE instance_plans SET status=''blocked''','not_runnable'),
    ('UPDATE instance_plans SET status=''cancelled''','not_runnable'),
    ('UPDATE instance_logs SET details=jsonb_set(details,''{assistant_recovery,respawnCount}'',''1'')','denied'),
    ('UPDATE instance_logs SET details=jsonb_set(details,''{assistant_recovery,uncertainToolEffect}'',''true'')','denied'),
    ('UPDATE instance_logs SET details=jsonb_set(details,''{assistant_recovery,execution,connectorIdHint}'',''"selected"'')','denied'),
    ('UPDATE instance_logs SET details=jsonb_set(details,''{prompt_source}'',''"assistant_workflow"'')','denied')
  ) cases(change,status) LOOP BEGIN
    EXECUTE change; PERFORM fixture.outcome(fixture.cmd(220,'start'),status); RAISE SQLSTATE 'ZTC01';
  EXCEPTION WHEN SQLSTATE 'ZTC01' THEN NULL; END; END LOOP;
END $$;
ROLLBACK;
