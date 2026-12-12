-- The real queue selector claims pending work only AFTER the running action is released.
-- Install its existing contract into this disposable fixture; never enqueue into a live project.
CREATE TABLE public.instance_pending_work(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),instance_id uuid REFERENCES remote_instances,
  site_id uuid REFERENCES sites,status text DEFAULT 'pending',created_at timestamptz DEFAULT clock_timestamp(),claimed_at timestamptz);
\ir ../../migrations/20260921183000_load_ready_pending_work.sql
BEGIN;
SET ROLE service_role;
-- Even a plan with an in_progress status does not gate unrelated normal arrivals before control.
SELECT fixture.action(290);
SELECT fixture.action(291); SELECT fixture.done(290);
DELETE FROM instance_logs WHERE id=fixture.id(290); -- Private keyed tombstone survives this erasure.
RESET ROLE;
UPDATE instance_logs SET created_at='2001-01-01' WHERE id=fixture.id(291);
UPDATE connector_result_private.record_turn_heads SET created_at='2001-01-01' WHERE instance_id=fixture.id(20);
INSERT INTO public.instance_pending_work(instance_id,site_id) VALUES(fixture.id(20),fixture.id(10));
SET ROLE service_role;
SELECT fixture.outcome(fixture.cmd(291,'start'),'start_requested',30);
DO $$ BEGIN
  -- No automatic stale-owner timeout, and duplicate submissions never become busy/new work.
  BEGIN PERFORM fixture.action(291); RAISE EXCEPTION 'Same accepted action was inserted twice'; EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN PERFORM fixture.action(290); RAISE EXCEPTION 'Erased action was re-admitted'; EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN PERFORM fixture.action(292); RAISE EXCEPTION 'New keyed Ask preempted original start';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN IF SQLERRM<>'plan_execution_busy' THEN RAISE; END IF; END;
  -- A queue/internal caller has no protected plan_control_session or Ask reservation of its own.
  BEGIN INSERT INTO instance_logs(id,instance_id,site_id,user_id,details) VALUES(fixture.id(293),fixture.id(20),fixture.id(10),fixture.id(1),
    '{"status":"running","prompt_source":"assistant_route"}'); RAISE EXCEPTION 'Queue preempted original start';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN IF SQLERRM<>'plan_execution_busy' THEN RAISE; END IF; END;
  IF EXISTS(SELECT FROM public.load_ready_pending_work()) THEN RAISE EXCEPTION 'Queue received busy instance'; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.instance_logs WHERE id IN (fixture.id(292),fixture.id(293))) OR EXISTS (
    SELECT FROM connector_result_private.direct_ask_submissions WHERE action_id IN (fixture.id(292),fixture.id(293)))
    OR (SELECT action_id FROM connector_result_private.record_turn_heads WHERE instance_id=fixture.id(20)) IS DISTINCT FROM fixture.id(291)
    THEN RAISE EXCEPTION 'Rejected insertion leaked an action, head or receipt'; END IF;
END $$;
SET ROLE service_role;
SELECT fixture.outcome(fixture.read(291),'start_requested',30);
-- Actually claim and finish every remaining step under the original receipt, not just a status assertion.
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery,inFlightKind}','"plan"') WHERE id=fixture.id(291);
DO $$ DECLARE step_no integer; expected uuid:=fixture.id(291); BEGIN
  FOR step_no IN 1..4 LOOP
    PERFORM fixture.outcome(fixture.read(291),'start_requested',30);
    UPDATE public.instance_plans SET steps=jsonb_set(steps,ARRAY[step_no::text],steps->step_no || jsonb_build_object(
      'status','in_progress','result',jsonb_build_object('assistant_execution',jsonb_build_object('version',1,'state','running','plan_control_action_id',expected))))
      WHERE id=fixture.id(30);
    UPDATE public.instance_plans SET steps=jsonb_set(steps,ARRAY[step_no::text],steps->step_no ||
      '{"status":"completed","result":{"receipt":"finished"}}'::jsonb), status=CASE WHEN step_no=4 THEN 'completed' ELSE 'in_progress' END
      WHERE id=fixture.id(30);
  END LOOP;
  BEGIN PERFORM fixture.action(292); RAISE EXCEPTION 'Arrival stole terminal response window';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN IF SQLERRM<>'plan_execution_busy' THEN RAISE; END IF; END;
END $$;
SELECT fixture.done(291);
DO $$ BEGIN
  IF (SELECT count(*) FROM public.load_ready_pending_work() WHERE instance_id=fixture.id(20))<>1 THEN
    RAISE EXCEPTION 'Completed turn stranded queued work'; END IF;
END $$;
-- The same *refused* key can now be submitted normally; there was never a second workflow/receipt.
SELECT fixture.action(292); SELECT fixture.outcome(fixture.read(291),NULL);
ROLLBACK;

-- A stale-looking in_progress plan on ANOTHER instance does not interact with this slot.
BEGIN;
SET ROLE service_role;
SELECT fixture.action(294); SELECT fixture.outcome(fixture.cmd(294,'start'),'start_requested',30);
SELECT fixture.action(295,'{}',2,21); SELECT fixture.outcome(fixture.cmd(295,'start',32,2,21),'start_requested',32);
SELECT fixture.outcome(fixture.read(294),'start_requested',30);
ROLLBACK;
