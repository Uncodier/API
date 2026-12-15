-- Stop only: a retired orphan's running checkpoint is evidence, not permission to resume.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL search_path='';

-- Deliberately only the observed v2 running checkpoint. New/ambiguous fields,
-- infra waits, leases and sandboxes must not be silently classified as history.
CREATE FUNCTION assistant_plan_private.retired_checkpoint(x jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT coalesce(cp @> '{"version":1,"state":"running","resultContractVersion":2}'
    AND cp-ARRAY['version','state','resultContractVersion','orphan_plan_claim_id','messages','turns','effectGateId']='{}'::jsonb
    AND (NOT cp ? 'effectGateId' OR (jsonb_typeof(cp->'effectGateId')='string'
      AND cp->>'effectGateId' COLLATE "C" ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))
    AND cp->>'orphan_plan_claim_id' COLLATE "C" ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    AND jsonb_typeof(cp->'turns')='number' AND cp->>'turns' COLLATE "C" ~ '^[0-9]+$'
    AND jsonb_typeof(cp->'messages')='array' AND cp->'messages'<>'[]'::jsonb
    AND coalesce(x->>'infrastructure_waiting','false')='false'
    AND coalesce(x->>'infrastructure_circuit_open','false')='false' AND x->>'infra_retry_after' IS NULL,false)
  FROM (SELECT x#>'{result,assistant_execution}' AS cp) checkpoint;
$$;

-- All callers already hold the instance and all sibling plans. The private pause
-- is minted under the plan lock by pause_orphan_plan, which retires the claim.
CREATE FUNCTION assistant_plan_private.retired_cancel_target(i public.remote_instances,p public.instance_plans) RETURNS boolean
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF (current_setting('transaction_isolation')='read committed' AND NOT i.is_archived
    AND i.status IN ('running','paused','stopped') AND (p.instance_id,p.site_id,p.user_id)=(i.id,i.site_id,i.user_id)
    AND p.status='paused' AND p.completion_reason='reconciliation_required' AND jsonb_typeof(p.steps)='array') IS NOT TRUE
    OR NOT EXISTS (SELECT FROM assistant_plan_private.bindings b WHERE b.plan_id=p.id AND b.status='paused'
      AND b.orphan_pause_reason=p.completion_reason AND b.action_id::text=p.metadata->>'orphan_plan_action_id') THEN RETURN false; END IF;
  PERFORM FROM public.instance_pending_work w WHERE w.instance_id=i.id ORDER BY w.id FOR SHARE NOWAIT;
  PERFORM FROM public.workflow_runs w WHERE w.instance_id=i.id ORDER BY w.id FOR SHARE NOWAIT;
  PERFORM FROM public.workflow_triggers t WHERE t.instance_id=i.id ORDER BY t.id FOR SHARE NOWAIT;
  RETURN assistant_plan_private.orphan_standalone(i,p) IS TRUE
    AND NOT EXISTS (SELECT FROM assistant_plan_private.orphans o WHERE o.instance_id=i.id)
    AND NOT EXISTS (SELECT FROM assistant_plan_private.receipts r WHERE r.instance_id=i.id AND r.outcome='start_requested')
    AND NOT EXISTS (SELECT FROM public.instance_pending_work w WHERE w.instance_id=i.id AND w.status IN ('claimed','pending'))
    AND NOT EXISTS (SELECT FROM public.instance_plans q WHERE q.instance_id=i.id AND q.id<>p.id
      AND (q.status IN ('completed','failed','cancelled')) IS NOT TRUE)
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(p.steps) x WHERE (jsonb_typeof(x)='object'
      AND jsonb_typeof(x->'id')='string' AND btrim(x->>'id')<>'' AND x->>'status' IN
      ('pending','in_progress','paused','blocked','completed','failed','cancelled','canceled','skipped')) IS NOT TRUE)
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(p.steps) x GROUP BY x->>'id' HAVING count(*)>1)
    AND 1=(SELECT count(*) FROM jsonb_array_elements(p.steps) x WHERE x->>'status'='in_progress'
      AND assistant_plan_private.retired_checkpoint(x));
END $$;

CREATE FUNCTION assistant_plan_private.retired_cancel_history(p public.instance_plans,x jsonb) RETURNS boolean
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT coalesce(p.status='cancelled' AND p.completion_reason='Cancelled by project manager' AND p.completed_at IS NOT NULL
    AND x->>'status'='cancelled' AND x->>'cancellation_reason'=p.completion_reason AND x->>'cancelled_at' IS NOT NULL
    AND assistant_plan_private.retired_checkpoint(x)
    AND EXISTS (SELECT FROM assistant_plan_private.bindings b WHERE b.plan_id=p.id AND b.status='cancelled'
      AND b.orphan_pause_reason='reconciliation_required') AND NOT EXISTS (SELECT FROM assistant_plan_private.orphans o WHERE o.plan_id=p.id),false);
$$;
REVOKE ALL ON FUNCTION assistant_plan_private.retired_checkpoint(jsonb),
  assistant_plan_private.retired_cancel_target(public.remote_instances,public.instance_plans),
  assistant_plan_private.retired_cancel_history(public.instance_plans,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Patch only reviewed private bodies. These are symbolic function names in the
-- canonical bootstrap, NOT local OIDs. Never replace/grant the public RPC. Keep
-- each installed function's attributes, owner, privileges and unrelated logic.
DO $migration$
DECLARE ui regprocedure:='public.cancel_quiescent_instance_plan(uuid,uuid)'::regprocedure;
  callee regprocedure:='location_acl_private.original_4379393(uuid,uuid)'::regprocedure;
  f record; definition text;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_proc WHERE oid=ui AND prosecdef AND prosrc=
    'BEGIN PERFORM public.location_acl_assert_unscoped_rpc(); PERFORM instance_acl.assert_original_parent(p_instance_id); RETURN location_acl_private.original_4379393($1,$2); END')
    OR NOT has_function_privilege('authenticated',ui,'EXECUTE') OR has_function_privilege('anon',ui,'EXECUTE')
    OR EXISTS (SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) r WHERE has_function_privilege(r,callee,'EXECUTE')) THEN
    RAISE EXCEPTION 'Unexpected cancel RPC authority; review target before installation'; END IF;
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid='public.guard_cancelled_instance_plan()'::regprocedure)<>'faaefa577bbdb9e2d04ca976f3418f35'
    OR EXISTS (SELECT FROM (VALUES ('assistant_plan_write_fence','assistant_plan_private.guard_plan_write()'::regprocedure),
    ('cancelled_instance_plan_guard','public.guard_cancelled_instance_plan()'::regprocedure),
    ('zz_orphan_plan_guard','assistant_plan_private.guard_orphan_update()'::regprocedure)) required(name,func)
    WHERE NOT EXISTS (SELECT FROM pg_trigger t WHERE t.tgrelid='public.instance_plans'::regclass AND t.tgname=required.name
      AND t.tgfoid=required.func AND t.tgtype=19 AND t.tgenabled IN ('O','A'))) THEN RAISE EXCEPTION 'Missing plan write fence'; END IF;

  FOR f IN SELECT * FROM (VALUES
    (callee,'be22fda61afb51e04691ddf2653d294f',
      $old$  changed integer;$old$, $new$  changed integer;
  retired boolean;$new$,
      $old$  IF COALESCE(instance.status,'') NOT IN ('paused','stopped')$old$,
      $new$  retired := assistant_plan_private.retired_cancel_target(instance,plan);
  IF (COALESCE(instance.status,'') NOT IN ('paused','stopped') AND NOT retired)
    OR (retired AND assistant_plan_private.busy(instance,plan.id,NULL,'cancel'))$new$,
      $old$    UPDATE public.instance_plans SET status = 'cancelled', steps = next_steps,$old$,
      $new$    IF retired THEN
      UPDATE assistant_plan_private.bindings SET status='cancelled' WHERE plan_id=plan.id AND status='paused'
        AND orphan_pause_reason='reconciliation_required' AND action_id::text=plan.metadata->>'orphan_plan_action_id';
      IF NOT FOUND THEN RAISE EXCEPTION 'Retired pause changed' USING ERRCODE='PT409'; END IF;
    END IF;
    UPDATE public.instance_plans SET status = 'cancelled', steps = next_steps,$new$),
    ('assistant_plan_private.busy(public.remote_instances,uuid,uuid,text)'::regprocedure,'0798f2f7a702caf4e205813769185662',
      $old$BEGIN$old$, $new$DECLARE retired boolean:=false;
BEGIN
  IF c='cancel' THEN
    SELECT assistant_plan_private.retired_cancel_target(i,q) INTO retired FROM public.instance_plans q WHERE q.id=p;
  END IF;$new$,
      $old$(assistant_plan_private.unsafe_step(x) AND NOT (q.id=p$old$,
      $new$(assistant_plan_private.unsafe_step(x) AND NOT assistant_plan_private.retired_cancel_history(q,x)
            AND NOT (coalesce(retired,false) AND q.id=p AND x->>'status' IS NOT DISTINCT FROM 'in_progress' AND assistant_plan_private.retired_checkpoint(x))
            AND NOT (q.id=p$new$,
      $old$l.id<>a$old$,$new$l.id IS DISTINCT FROM a$new$),
    ('assistant_plan_private.orphan_busy(public.remote_instances,uuid,uuid,uuid)'::regprocedure,'7dfdb06ae731c90297d0175eca2c1d73',
      $old$(assistant_plan_private.unsafe_step(x) AND NOT (q.id=p$old$,
      $new$(assistant_plan_private.unsafe_step(x) AND NOT assistant_plan_private.retired_cancel_history(q,x) AND NOT (q.id=p$new$,
      NULL,NULL,NULL,NULL),
    ('assistant_plan_private.guard_plan_write()'::regprocedure,'4c6dbb4fd0df60c89d2f73d46a9428d3',
      $old$  IF server_write IS NOT TRUE THEN$old$,
      $new$  -- Only the authorized cancel routine can change the protected binding from
  -- paused to cancelled in this transaction while the old row is still paused.
  IF server_write IS NOT TRUE AND NOT coalesce(b.status='cancelled' AND OLD.status='paused' AND NEW.status='cancelled'
    AND b.orphan_pause_reason='reconciliation_required' AND OLD.completion_reason=b.orphan_pause_reason
    AND OLD.metadata->>'orphan_plan_action_id'=b.action_id::text AND NEW.completion_reason='Cancelled by project manager'
    AND to_jsonb(NEW)-ARRAY['status','steps','completed_at','completion_reason','updated_at']
      =to_jsonb(OLD)-ARRAY['status','steps','completed_at','completion_reason','updated_at'],false) THEN$new$,
      NULL,NULL,NULL,NULL)
  ) AS changes(target,digest,old1,new1,old2,new2,old3,new3) LOOP
    SELECT pg_get_functiondef(oid) INTO definition FROM pg_proc WHERE oid=f.target AND md5(prosrc)=f.digest;
    IF definition IS NULL OR strpos(definition,f.old1)=0 OR strpos(definition,f.old2)=0 OR strpos(definition,f.old3)=0 THEN
      RAISE EXCEPTION 'Review unexpected definition: %',f.target; END IF;
    definition:=replace(definition,f.old1,f.new1);
    IF f.old2 IS NOT NULL THEN definition:=replace(definition,f.old2,f.new2); END IF;
    IF f.old3 IS NOT NULL THEN definition:=replace(definition,f.old3,f.new3); END IF;
    EXECUTE definition;
  END LOOP;
END $migration$;
COMMIT;