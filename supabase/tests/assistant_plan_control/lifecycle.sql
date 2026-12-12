BEGIN;
SET ROLE service_role;
SELECT fixture.action(100);
SELECT fixture.outcome(fixture.read(100),NULL);
SELECT fixture.outcome(fixture.cmd(100,'start'),'start_requested',30);
SELECT fixture.outcome(fixture.cmd(100,'start'),'start_requested',30);
SELECT fixture.outcome(fixture.cmd(100,'pause'),'conflict');
SELECT fixture.outcome(fixture.cmd(100,'start',31),'conflict');
SELECT fixture.outcome(fixture.read(100),'start_requested',30);
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM public.instance_plans WHERE id=fixture.id(30) AND status='in_progress' AND steps=fixture.steps()) OR
    NOT EXISTS (SELECT FROM public.instance_plans WHERE id=fixture.id(31) AND status='pending' AND steps=fixture.steps()) THEN
    RAISE EXCEPTION 'Wrong exact plan or completed work changed'; END IF;
END $$;
-- Persisted conversation checkpoint after the tool, then hand off to the SAME action's plan phase.
UPDATE instance_logs SET details=jsonb_set(details#-'{assistant_recovery,inFlightKind}','{assistant_recovery,inFlight}','false') WHERE id=fixture.id(100);
SELECT fixture.outcome(fixture.read(100),'start_requested',30);
UPDATE instance_logs SET details=jsonb_set(jsonb_set(details,'{assistant_recovery,inFlight}','true'),'{assistant_recovery,inFlightKind}','"plan"') WHERE id=fixture.id(100);
SELECT fixture.outcome(fixture.read(100),'start_requested',30);
-- No new turn (not even one that would ask to pause) is admitted based on its unknown intent.
DO $$ BEGIN
  BEGIN PERFORM fixture.action(101); RAISE EXCEPTION 'New Ask preempted active runner';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN IF SQLERRM<>'plan_execution_busy' THEN RAISE; END IF; END;
END $$;
SELECT fixture.outcome(fixture.read(100),'start_requested',30);
-- Explicit Stop of the ORIGINAL running action is still authorized by the ordinary status guard.
SET ROLE authenticated;
UPDATE instance_logs SET details=jsonb_set(details,'{status}','"stopped"') WHERE id=fixture.id(100);
SET ROLE service_role;
SELECT fixture.outcome(fixture.read(100),NULL);
SELECT fixture.action(101);
SELECT fixture.outcome(fixture.cmd(101,'pause'),'paused',30);
SELECT fixture.outcome(fixture.read(101),'paused',30);
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM public.instance_plans WHERE id=fixture.id(30) AND steps=fixture.steps() AND status='paused') THEN
    RAISE EXCEPTION 'Pause destroyed evidence'; END IF;
  BEGIN UPDATE public.instance_plans SET status='in_progress' WHERE id=fixture.id(30); RAISE EXCEPTION 'Late resume worked'; EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN UPDATE public.instance_plans SET steps='[]' WHERE id=fixture.id(30); RAISE EXCEPTION 'Late step worked'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
SELECT fixture.done(101); SELECT fixture.action(102);
SELECT fixture.outcome(fixture.cmd(102,'pause'),'already_paused',30);
SELECT fixture.done(102); SELECT fixture.action(103); SELECT fixture.outcome(fixture.cmd(103,'start'),'start_requested',30);
-- Flush with acknowledgement before side effects. An unbound or superseded start is never admitted.
CREATE FUNCTION pg_temp.claim(n integer) RETURNS void LANGUAGE sql AS $$
 UPDATE public.instance_plans SET steps=jsonb_set(steps,'{1}',steps->1 || jsonb_build_object('status','in_progress',
   'result',jsonb_build_object('assistant_execution',jsonb_strip_nulls(jsonb_build_object('version',1,'state','running','plan_control_action_id',fixture.id(n))))))
 WHERE id=fixture.id(30) $$;
DO $$ BEGIN
  BEGIN PERFORM pg_temp.claim(NULL); RAISE EXCEPTION 'Untagged runner stole plan'; EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN PERFORM pg_temp.claim(100); RAISE EXCEPTION 'Stale runner stole resumed plan'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery,inFlightKind}','"plan"') WHERE id=fixture.id(103);
RESET ROLE;
DO $$ BEGIN
  BEGIN
    INSERT INTO requirements(metadata) VALUES(jsonb_build_object('runner_instance_id',fixture.id(20)));
    PERFORM pg_temp.claim(103); RAISE EXCEPTION 'New requirement was taken after handoff';
  EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
SET ROLE service_role;
SELECT pg_temp.claim(103); SELECT fixture.outcome(fixture.read(103),'start_requested',30);
DO $$ BEGIN
  BEGIN PERFORM fixture.action(104); RAISE EXCEPTION 'New Ask stole an in-flight step';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN IF SQLERRM<>'plan_execution_busy' THEN RAISE; END IF; END;
END $$;
SELECT fixture.outcome(fixture.read(103),'start_requested',30);
SET ROLE authenticated;
UPDATE instance_logs SET details=jsonb_set(details,'{status}','"cancelled"') WHERE id=fixture.id(103);
SET ROLE service_role;
SELECT fixture.action(104); SELECT fixture.outcome(fixture.cmd(104,'pause'),'busy');
SELECT fixture.outcome(fixture.cmd(104,'cancel'),'conflict'); SELECT fixture.outcome(fixture.read(103),NULL);
-- Releasing the action does NOT erase uncertainty. Only a real settled checkpoint makes the step safe.
UPDATE instance_plans SET steps=jsonb_set(steps,'{1,result,assistant_execution}',
  '{"version":1,"state":"exhausted","awaitingInput":true,"messages":[{"role":"tool","content":"saved result"}]}') WHERE id=fixture.id(30);
SELECT fixture.outcome(fixture.cmd(104,'pause'),'busy'); -- The original no-op is durable.
SELECT fixture.done(104); SELECT fixture.action(105);
CREATE TEMP TABLE evidence AS SELECT steps FROM instance_plans WHERE id=fixture.id(30);
SELECT fixture.outcome(fixture.cmd(105,'start'),'start_requested',30);
DO $$ BEGIN IF (SELECT steps FROM evidence) IS DISTINCT FROM (SELECT steps FROM instance_plans WHERE id=fixture.id(30))
  THEN RAISE EXCEPTION 'Start rewrote saved execution'; END IF; END $$;
SELECT fixture.done(105); SELECT fixture.action(106); SELECT fixture.outcome(fixture.cmd(106,'cancel'),'cancelled',30);
SELECT fixture.outcome(fixture.cmd(106,'cancel'),'cancelled',30);
DO $$ DECLARE after jsonb; before jsonb; BEGIN
  SELECT steps INTO after FROM public.instance_plans WHERE id=fixture.id(30) AND status='cancelled'; SELECT steps INTO before FROM evidence;
  IF after->0 IS DISTINCT FROM before->0 OR after#>'{1,result}' IS DISTINCT FROM before#>'{1,result}'
    OR (SELECT count(*) FROM jsonb_array_elements(after) x WHERE x->>'status'='cancelled')<>4 THEN RAISE EXCEPTION 'Cancellation evidence mismatch'; END IF;
  BEGIN PERFORM pg_temp.claim(103); RAISE EXCEPTION 'Late step on cancelled plan'; EXCEPTION WHEN check_violation THEN NULL; END;
END $$;
SELECT fixture.done(106); SELECT fixture.action(107); SELECT fixture.outcome(fixture.cmd(107,'cancel'),'already_cancelled',30);
SELECT fixture.done(107); SELECT fixture.action(108); SELECT fixture.outcome(fixture.cmd(108,'start'),'not_runnable');
ROLLBACK;
