-- More ineligible rows than one scan budget. A malformed association cannot poison
-- the tick. All eligible targets eventually appear, and no listing changes a plan.
BEGIN;
CREATE TEMP TABLE seen(id uuid PRIMARY KEY);
DO $$ DECLARE i int; instance uuid; action uuid; plan uuid; n int; BEGIN
  FOR j IN 1..75 LOOP
    i:=500+j; instance:=fixture.id(i); action:=fixture.id(1000+j); plan:=fixture.id(2000+j);
    INSERT INTO remote_instances(id,site_id,user_id) VALUES(instance,fixture.id(10),fixture.id(2));
    PERFORM fixture.action(1000+j,'{}',2,i);
    INSERT INTO instance_plans(id,site_id,instance_id,user_id,status,metadata,steps) VALUES(plan,fixture.id(10),instance,fixture.id(2),
      'pending',jsonb_build_object('orphan_plan_action_id',action),'[{"id":"s","order":1,"status":"pending"}]');
    PERFORM fixture.check_bool(public.enqueue_ready_orphan_plan(plan,fixture.id(10),instance,fixture.id(2),action),true,'scan setup');
    UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery}',((details->'assistant_recovery')-'inFlightKind') || '{"inFlight":false}') WHERE id=action;
    PERFORM fixture.done(1000+j);
    IF j<=65 THEN INSERT INTO workflow_triggers(instance_id,enabled) VALUES(instance,false); END IF;
  END LOOP;
  FOR j IN 1..5 LOOP
    WITH listed AS MATERIALIZED (SELECT public.list_ready_orphan_plans() id),
      remember AS (INSERT INTO seen SELECT id FROM listed ON CONFLICT DO NOTHING)
      SELECT count(*) INTO n FROM listed;
    IF n>5 THEN RAISE EXCEPTION 'Unbounded list: %',n; END IF;
  END LOOP;
  IF (SELECT count(*) FROM seen)<>10 OR EXISTS(SELECT FROM seen WHERE id<fixture.id(2066)) OR
    EXISTS(SELECT FROM instance_plans WHERE id IN (SELECT id FROM seen) AND (status<>'pending' OR started_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'Scan starved eligible targets, selected a workflow, or started work'; END IF;
END $$;
ROLLBACK;
\echo Bounded orphan scan rotates past ineligible targets without claiming.
