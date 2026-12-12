\ir admission.sql

-- Independent PostgreSQL backends through THIS disposable cluster's Unix socket only.
CREATE EXTENSION dblink;
DO $$ BEGIN
  IF inet_server_addr() IS NOT NULL OR current_database()<>'offline_plan_control' OR current_setting('listen_addresses')<>''
    OR current_setting('unix_socket_directories') !~ '^/[^, ]+$' THEN RAISE EXCEPTION 'Not an isolated socket'; END IF;
END $$;
SELECT dblink_connect('worker',format('host=%s port=%s dbname=offline_plan_control user=%s application_name=plan_control_offline_worker',
  current_setting('unix_socket_directories'),current_setting('port'),current_user));
SELECT dblink_exec('worker','SET ROLE service_role');
SELECT dblink_connect('arrival',format('host=%s port=%s dbname=offline_plan_control user=%s application_name=plan_control_offline_arrival',
  current_setting('unix_socket_directories'),current_setting('port'),current_user));
SELECT dblink_exec('arrival','SET ROLE service_role');
CREATE FUNCTION fixture.wait_for_worker_lock(backend text DEFAULT 'plan_control_offline_worker') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  FOR n IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS(SELECT FROM pg_stat_activity WHERE application_name=backend AND wait_event_type='Lock') THEN RETURN; END IF;
    PERFORM pg_sleep(.01);
  END LOOP;
  RAISE EXCEPTION 'Expected competing backend to wait for row lock';
END $$;
SET ROLE service_role;
SELECT fixture.action(300);
BEGIN;
SELECT fixture.outcome(fixture.cmd(300,'start'),'start_requested',30);
SELECT dblink_send_query('worker',$q$SELECT fixture.cmd(300,'start',31)$q$);
SELECT dblink_send_query('arrival',$q$SELECT fixture.action(310)$q$);
RESET ROLE; SELECT fixture.wait_for_worker_lock(); SELECT fixture.wait_for_worker_lock('plan_control_offline_arrival'); COMMIT;
DO $$ BEGIN
  BEGIN PERFORM * FROM dblink_get_result('arrival') t(v text); RAISE EXCEPTION 'Competing insert raced past start';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN IF SQLERRM<>'plan_execution_busy' THEN RAISE; END IF; END;
  IF EXISTS(SELECT FROM instance_logs WHERE id=fixture.id(310)) OR EXISTS(SELECT FROM connector_result_private.direct_ask_submissions WHERE action_id=fixture.id(310)) THEN
    RAISE EXCEPTION 'Competing insert left an action/reservation'; END IF;
END $$;
SELECT * FROM dblink_get_result('arrival') t(v text);
SELECT fixture.outcome(fixture.read(300),'start_requested',30);
SELECT fixture.outcome(v,'conflict') FROM dblink_get_result('worker') t(v jsonb);
SELECT * FROM dblink_get_result('worker') t(v jsonb);
DO $$ BEGIN IF (SELECT count(*) FROM assistant_plan_private.receipts)<>1 OR (SELECT status FROM instance_plans WHERE id=fixture.id(31))<>'pending'
 THEN RAISE EXCEPTION 'Race allocated two commands'; END IF; END $$;
SET ROLE service_role;
SELECT fixture.done(300); SELECT fixture.action(301);
BEGIN;
SELECT fixture.outcome(fixture.cmd(301,'pause'),'paused',30);
-- Worker selected an old plan snapshot and is now trying to write it as runnable.
SELECT dblink_send_query('worker',$q$UPDATE public.instance_plans SET steps=fixture.steps(),status='in_progress' WHERE id=fixture.id(30) RETURNING status$q$);
RESET ROLE; SELECT fixture.wait_for_worker_lock(); COMMIT;
DO $$ BEGIN
  BEGIN PERFORM * FROM dblink_get_result('worker') t(v text); RAISE EXCEPTION 'Stale step write revived paused plan';
  EXCEPTION WHEN check_violation THEN NULL; END;
  IF (SELECT status FROM instance_plans WHERE id=fixture.id(30))<>'paused' THEN RAISE EXCEPTION 'Pause lost'; END IF;
END $$;
SELECT * FROM dblink_get_result('worker') t(v text);
-- The committed start cannot race through an in-progress legacy step write. Once the
-- conflicting writer commits we must see its running checkpoint, never replace it from a stale read.
SET ROLE service_role;
SELECT fixture.done(301); SELECT fixture.action(302);
SELECT dblink_exec('worker','BEGIN');
SELECT dblink_exec('worker',$q$UPDATE public.instance_plans SET steps=jsonb_set(steps,'{1,status}','"in_progress"') WHERE id=fixture.id(31)$q$);
SELECT fixture.outcome(fixture.cmd(302,'start',31),'conflict');
SELECT dblink_exec('worker','COMMIT');
SELECT fixture.outcome(fixture.cmd(302,'start',31),'busy');
SELECT fixture.outcome(fixture.read(302),'busy');
RESET ROLE;
-- Reverse the race: if a new human action was admitted FIRST, an older turn cannot claim a plan
-- from a pre-lock snapshot. A second copy of the just-inserted key must still get 23505.
SELECT fixture.done(302); SELECT fixture.action(311);
BEGIN;
SELECT fixture.action(312);
SELECT dblink_send_query('worker',$q$SELECT fixture.cmd(311,'start',30)$q$);
SELECT dblink_send_query('arrival',$q$SELECT fixture.action(312)$q$);
SELECT fixture.wait_for_worker_lock(); SELECT fixture.wait_for_worker_lock('plan_control_offline_arrival'); COMMIT;
SELECT fixture.outcome(v,'denied') FROM dblink_get_result('worker') t(v jsonb);
SELECT * FROM dblink_get_result('worker') t(v jsonb);
DO $$ BEGIN
  BEGIN PERFORM * FROM dblink_get_result('arrival') t(v text); RAISE EXCEPTION 'Concurrent duplicate inserted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
END $$;
SELECT * FROM dblink_get_result('arrival') t(v text);
-- A snapshot predating the receipt but containing its original action must not advance the
-- head. Legacy trusted inserts without a controlled start still work at this isolation level.
UPDATE public.instance_plans SET steps=fixture.steps() WHERE id=fixture.id(31); -- retire prior race fixture
SELECT fixture.done(311); SELECT fixture.done(312); SELECT fixture.action(320);
SELECT dblink_exec('arrival','BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT * FROM dblink('arrival',$q$SELECT id FROM public.instance_logs WHERE id=fixture.id(320)$q$) t(id uuid);
SELECT fixture.outcome(fixture.cmd(320,'start',30),'start_requested',30);
DO $$ BEGIN
  BEGIN PERFORM dblink_exec('arrival',$q$INSERT INTO public.instance_logs(id,instance_id,site_id,user_id) VALUES(fixture.id(321),fixture.id(20),fixture.id(10),fixture.id(1))$q$);
    RAISE EXCEPTION 'Old transaction preempted runner';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN IF SQLERRM<>'plan_execution_busy' THEN RAISE; END IF; END;
END $$;
SELECT dblink_exec('arrival','ROLLBACK');
SELECT fixture.outcome(fixture.read(320),'start_requested',30); SELECT fixture.done(320);
SELECT dblink_exec('arrival','BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT dblink_exec('arrival',$q$INSERT INTO public.instance_logs(id,instance_id,site_id,user_id) VALUES(fixture.id(321),fixture.id(20),fixture.id(10),fixture.id(1))$q$);
SELECT dblink_exec('arrival','COMMIT');
SELECT dblink_disconnect('arrival'); SELECT dblink_disconnect('worker');
\echo Local plan lifecycle, authorization and two-session races passed.
