-- A paused manual Ask with a consumed checkpoint is not restartable. A fresh,
-- authorized Ask can retire the remaining work without settling the old effect.
-- No backfill, RPC grants, queue operations or changes to historical receipts.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL search_path='';

ALTER TABLE assistant_plan_private.bindings ADD COLUMN retired_manual_action uuid,
  ADD CHECK (retired_manual_action IS NULL OR (status='cancelled' AND orphan_pause_reason IS NULL
    AND cancelled_claim_id IS NULL AND cancelled_step_id IS NULL));

CREATE FUNCTION assistant_plan_private.manual_checkpoint(x jsonb, origin uuid) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT coalesce(origin IS NOT NULL AND x#>'{result,assistant_execution}' = jsonb_build_object(
      'version',1,'state','running','resultContractVersion',2,'plan_control_action_id',origin)
    AND x->>'completed_at' IS NULL AND coalesce(x->>'infrastructure_waiting','false')='false'
    AND coalesce(x->>'infrastructure_circuit_open','false')='false' AND x->>'infra_retry_after' IS NULL,false);
$$;

-- Called only in the existing authorized, non-replay cancel branch. The caller
-- already locked the instance, sibling plans, workflows, triggers and Ask head.
CREATE FUNCTION assistant_plan_private.retired_manual_step(i public.remote_instances,p public.instance_plans,a uuid)
RETURNS text LANGUAGE plpgsql SET search_path='' AS $$
DECLARE origin uuid; x jsonb;
BEGIN
  IF (current_setting('transaction_isolation')='read committed' AND a IS NOT NULL AND NOT i.is_archived
      AND i.status IN ('running','paused','stopped','uninstantiated') AND (p.instance_id,p.site_id,p.user_id)=(i.id,i.site_id,i.user_id)
      AND p.status='paused' AND p.completed_at IS NULL AND (p.completion_reason IS NULL OR p.completion_reason='reconciliation_required')
      AND jsonb_typeof(p.steps)='array') IS NOT TRUE THEN RETURN NULL; END IF;
  -- The binding identifies the actual former executor. close_action retires
  -- its start receipt when the action stops. Neither age nor JSON alone suffices.
  SELECT b.action_id INTO origin FROM assistant_plan_private.bindings b
    JOIN assistant_plan_private.receipts r USING(plan_id,action_id)
    JOIN public.instance_logs l ON (l.id,l.site_id,l.instance_id,l.user_id)=(r.action_id,r.site_id,r.instance_id,r.user_id)
    JOIN connector_result_private.direct_ask_submissions k ON k.action_id=l.id
    WHERE b.plan_id=p.id AND b.status='paused' AND b.action_id<>a AND b.orphan_pause_reason IS NULL
      AND (r.site_id,r.instance_id,r.user_id,r.command,r.outcome)=(p.site_id,p.instance_id,p.user_id,'start','conflict')
      AND l.log_type='user_action' AND l.trusted_user_action
      AND l.details @> '{"status":"paused","prompt_source":"assistant_route","execution_mode":"direct","plan_control_session":true,
        "assistant_recovery":{"version":1,"inFlight":true,"inFlightKind":"plan","respawnCount":0,
          "execution":{"executionMode":"direct","callerSource":"interactive","catalogUserSession":true}}}'
      AND NOT (l.details->'assistant_recovery' ?| ARRAY['lease_token','stepRetry','retryNotBefore','settledTurnPending','settledRecovery'])
    FOR SHARE OF b,r,l,k NOWAIT;
  IF NOT FOUND OR (SELECT count(*) FROM jsonb_array_elements(p.steps) s WHERE s->>'status'='in_progress')<>1 THEN RETURN NULL; END IF;
  SELECT s INTO x FROM jsonb_array_elements(p.steps) s WHERE s->>'status'='in_progress';
  IF NOT assistant_plan_private.manual_checkpoint(x,origin) THEN RETURN NULL; END IF;
  PERFORM FROM public.instance_pending_work w WHERE w.instance_id=i.id ORDER BY w.id FOR SHARE NOWAIT;
  IF assistant_plan_private.orphan_standalone(i,p) IS NOT TRUE
    OR EXISTS (SELECT FROM assistant_plan_private.orphans o WHERE o.instance_id=i.id)
    OR EXISTS (SELECT FROM assistant_plan_private.receipts r WHERE r.instance_id=i.id AND r.outcome='start_requested')
    OR EXISTS (SELECT FROM public.instance_pending_work w WHERE w.instance_id=i.id AND w.status IN ('pending','claimed'))
    OR EXISTS (SELECT FROM public.instance_plans q WHERE q.instance_id=i.id AND q.id<>p.id
      AND (q.status IN ('completed','failed','cancelled')) IS NOT TRUE) THEN RETURN NULL; END IF;
  RETURN x->>'id';
END $$;
REVOKE ALL ON FUNCTION assistant_plan_private.manual_checkpoint(jsonb,uuid),
  assistant_plan_private.retired_manual_step(public.remote_instances,public.instance_plans,uuid)
  FROM PUBLIC,anon,authenticated,service_role;

-- Keep the existing orphan and UI paths intact. The old start identity survives
-- a later already_cancelled action or log erasure on the protected binding.
DO $patch$
DECLARE f record; definition text;
BEGIN
  IF EXISTS (SELECT FROM (VALUES
    ('assistant_plan_write_fence','assistant_plan_private.guard_plan_write()'::regprocedure,'ae122db7dc633cb8c303df86862fdc3a'),
    ('cancelled_instance_plan_guard','public.guard_cancelled_instance_plan()'::regprocedure,'faaefa577bbdb9e2d04ca976f3418f35'),
    ('assistant_plan_close_action','assistant_plan_private.close_action()'::regprocedure,'7583cde73a8356f90d3e4f3dc2f1381b')) v(t,fn,digest)
    WHERE NOT EXISTS (SELECT FROM pg_trigger g JOIN pg_proc proc ON proc.oid=g.tgfoid
      WHERE g.tgrelid=CASE WHEN v.t='assistant_plan_close_action' THEN 'public.instance_logs'::regclass ELSE 'public.instance_plans'::regclass END
      AND g.tgname=v.t AND g.tgfoid=v.fn AND g.tgenabled IN ('O','A') AND md5(proc.prosrc)=v.digest)) THEN
    RAISE EXCEPTION 'Missing or changed plan retirement fence'; END IF;
  FOR f IN SELECT * FROM (VALUES
    ('assistant_plan_private.busy(public.remote_instances,uuid,uuid,text)'::regprocedure,'5359508d6be8bc9f03a2e90f38827915',
      $old$DECLARE retired boolean:=false;$old$, $new$DECLARE retired boolean:=false; manual_step text;$new$,
      $old$  IF c='cancel' THEN$old$,
      $new$  IF c='cancel' AND a IS NOT NULL THEN
    SELECT assistant_plan_private.retired_manual_step(i,q,a) INTO manual_step FROM public.instance_plans q WHERE q.id=p;
  END IF;
  IF c='cancel' THEN$new$,
      $old$AND NOT (coalesce(retired,false) AND q.id=p$old$,
      $new$AND NOT (manual_step IS NOT NULL AND q.id=p AND x->>'status' IS NOT DISTINCT FROM 'in_progress'
              AND x->>'id' IS NOT DISTINCT FROM manual_step)
            AND NOT (coalesce(retired,false) AND q.id=p$new$),
    ('assistant_plan_private.control(uuid,uuid,uuid,uuid,uuid,text,boolean)'::regprocedure,'bcd9420fc410605e48a05876afae79f8',
      $old$SET action_id=excluded.action_id,status=excluded.status;$old$,
      $new$SET action_id=excluded.action_id,status=excluded.status,
        retired_manual_action=CASE WHEN answer='cancelled' AND bindings.status='paused' AND bindings.orphan_pause_reason IS NULL
          AND EXISTS (SELECT FROM jsonb_array_elements(p.steps) x WHERE x->>'status'='in_progress'
            AND assistant_plan_private.manual_checkpoint(x,bindings.action_id)) THEN bindings.action_id
          ELSE bindings.retired_manual_action END;$new$,NULL,NULL,NULL,NULL),
    ('assistant_plan_private.retired_cancel_history(public.instance_plans,jsonb)'::regprocedure,'1f2658f597ff1717b6c2bd676d5d9b37',
      $old$AND assistant_plan_private.retired_checkpoint(x)
    AND EXISTS (SELECT FROM assistant_plan_private.bindings b WHERE b.plan_id=p.id AND b.status='cancelled'
      AND b.orphan_pause_reason='reconciliation_required')$old$,
      $new$AND EXISTS (SELECT FROM assistant_plan_private.bindings b WHERE b.plan_id=p.id AND b.status='cancelled'
      AND ((b.orphan_pause_reason='reconciliation_required' AND assistant_plan_private.retired_checkpoint(x))
        OR assistant_plan_private.manual_checkpoint(x,b.retired_manual_action)))$new$,NULL,NULL,NULL,NULL)
  ) AS edits(target,digest,old1,new1,old2,new2,old3,new3) LOOP
    SELECT pg_get_functiondef(oid) INTO definition FROM pg_proc WHERE oid=f.target AND md5(prosrc)=f.digest;
    IF definition IS NULL OR strpos(definition,f.old1)=0 OR strpos(definition,f.old2)=0 OR strpos(definition,f.old3)=0 THEN
      RAISE EXCEPTION 'Review unexpected definition: %',f.target; END IF;
    definition:=replace(definition,f.old1,f.new1);
    IF f.old2 IS NOT NULL THEN definition:=replace(definition,f.old2,f.new2); END IF;
    IF f.old3 IS NOT NULL THEN definition:=replace(definition,f.old3,f.new3); END IF;
    EXECUTE definition;
  END LOOP;
END $patch$;
COMMIT;