-- No scan/backfill. Only a protected native Ask INSERT can establish birth provenance.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE TABLE assistant_plan_private.orphans (
  plan_id uuid PRIMARY KEY REFERENCES public.instance_plans ON DELETE CASCADE,
  site_id uuid NOT NULL, instance_id uuid NOT NULL, user_id uuid NOT NULL,
  action_id uuid NOT NULL, -- do not silently drop the active write fence on log erasure
  ready_at timestamptz, claim_id uuid, CHECK (claim_id IS NULL OR ready_at IS NOT NULL)
);
ALTER TABLE assistant_plan_private.orphans ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_plan_private.orphans FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX orphan_plan_candidates ON assistant_plan_private.orphans(ready_at,plan_id)
  WHERE ready_at IS NOT NULL AND claim_id IS NULL;
CREATE INDEX orphan_plan_action ON assistant_plan_private.orphans(action_id);

CREATE FUNCTION assistant_plan_private.orphan_step_pristine(x jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT jsonb_typeof(x)='object' AND jsonb_typeof(x->'id')='string' AND btrim(x->>'id')<>''
    AND jsonb_typeof(x->'order')='number' AND (x->>'order') ~ '^-?[0-9]+$'
    AND x->>'status'='pending' AND x->>'result' IS NULL AND x->>'actual_output' IS NULL
    AND x->>'started_at' IS NULL AND x->>'completed_at' IS NULL AND x->>'error_message' IS NULL
    AND jsonb_typeof(coalesce(x->'metadata','{}'))='object' AND coalesce(x->'metadata','{}')-ARRAY['protected_routes','validation_targets']='{}'::jsonb
    AND coalesce(x->'artifacts','[]')='[]' AND coalesce(x->'retry_count','0')='0'
    -- Native creator's definition fields only. New executor fields must be reviewed.
    AND x-ARRAY['id','title','description','order','status','type','instructions','expected_output','success_criteria',
      'validation_rules','actual_output','started_at','completed_at','retry_count','error_message','artifacts','role',
      'skill','requires_sandbox','requires_browser','browser_interaction_required','browser_allowed_domains',
      'browser_secret_names','test_command','metadata','result']='{}'::jsonb;
$$;
CREATE FUNCTION assistant_plan_private.orphan_pristine(p public.instance_plans) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT p.started_at IS NULL AND p.completed_at IS NULL AND p.completion_reason IS NULL
    AND p.error_message IS NULL AND p.actual_duration_minutes IS NULL AND p.steps_completed=0 AND p.retry_count=0
    AND p.progress_percentage=0 AND coalesce(to_jsonb(p)->'results','{}')='{}' AND p.artifacts='[]' AND p.depends_on='[]' AND p.blocks='[]'
    AND CASE WHEN jsonb_typeof(p.steps)='array' THEN jsonb_array_length(p.steps)=p.steps_total AND p.steps_total>0
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(p.steps) x WHERE assistant_plan_private.orphan_step_pristine(x) IS NOT TRUE)
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(p.steps) x GROUP BY x->>'id' HAVING count(*)>1)
      ELSE false END;
$$;
CREATE FUNCTION assistant_plan_private.orphan_server() RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT current_setting('role') IN ('service_role','postgres','supabase_admin') OR
    (current_setting('role')='none' AND session_user=current_user AND current_user IN ('postgres','supabase_admin','service_role'));
$$;
CREATE FUNCTION assistant_plan_private.orphan_birth() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a uuid;
BEGIN
  IF NOT assistant_plan_private.orphan_server() THEN RAISE insufficient_privilege; END IF;
  a := (NEW.metadata->>'orphan_plan_action_id')::uuid;
  IF NEW.status IN ('blocked','pending') AND assistant_plan_private.orphan_pristine(NEW)
    AND assistant_plan_private.action_admitted(NEW.site_id,NEW.instance_id,NEW.user_id,a,true) THEN
    INSERT INTO assistant_plan_private.orphans(plan_id,site_id,instance_id,user_id,action_id)
      VALUES(NEW.id,NEW.site_id,NEW.instance_id,NEW.user_id,a);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER orphan_plan_birth AFTER INSERT ON public.instance_plans FOR EACH ROW
  WHEN (NEW.metadata ? 'orphan_plan_action_id') EXECUTE FUNCTION assistant_plan_private.orphan_birth();

-- A late service write must not turn a stopped/paused/failed origin into a handoff.
-- Do not remove a claimed row: it still fences delayed checkpoint writes even if
-- its log was erased. The immutable Ask submission prevents resurrection of that id.
CREATE FUNCTION assistant_plan_private.withdraw_orphan_action() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  DELETE FROM assistant_plan_private.orphans WHERE action_id=NEW.id AND claim_id IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER orphan_plan_action_stop AFTER UPDATE ON public.instance_logs FOR EACH ROW
  WHEN (OLD.details->'plan_control_session'='true'::jsonb AND NEW.details->>'status' IS DISTINCT FROM OLD.details->>'status'
    AND (NEW.details->>'status' IS DISTINCT FROM 'completed' OR OLD.details->>'status' IS DISTINCT FROM 'running'))
  EXECUTE FUNCTION assistant_plan_private.withdraw_orphan_action();

-- Stricter than manual control: even disabled triggers, completed runs on siblings
-- and historical requirement bindings make an instance ineligible.
CREATE FUNCTION assistant_plan_private.orphan_standalone(i public.remote_instances,p public.instance_plans) RETURNS boolean
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT assistant_plan_private.standalone(i,p)
    AND NOT EXISTS (SELECT FROM public.workflow_triggers t WHERE t.instance_id=i.id OR t.template_plan_id IN
      (SELECT q.id FROM public.instance_plans q WHERE q.instance_id=i.id))
    AND NOT EXISTS (SELECT FROM public.workflow_runs r WHERE r.instance_id=i.id OR r.template_plan_id IN
      (SELECT q.id FROM public.instance_plans q WHERE q.instance_id=i.id) OR r.run_plan_id IN
      (SELECT q.id FROM public.instance_plans q WHERE q.instance_id=i.id))
    AND NOT EXISTS (SELECT FROM public.instance_plans child JOIN public.instance_plans parent ON parent.id=child.parent_plan_id WHERE parent.instance_id=i.id)
    AND NOT EXISTS (SELECT FROM public.instance_plans q WHERE q.instance_id=i.id AND
      (q.command_id IS NOT NULL OR q.parent_plan_id IS NOT NULL OR assistant_plan_private.managed(q.metadata)
      OR EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(q.steps)='array' THEN q.steps ELSE '[]' END) x
        WHERE assistant_plan_private.managed(x->'metadata') OR x ?| ARRAY['requirement_id','backlog_item_id','workflow_id','workflow_run_id'])))
    -- Additional durable witnesses introduced after robot_instance_requirement_candidates().
    AND NOT EXISTS (SELECT FROM public.requirement_archived_runner_reassignments r
      WHERE r.instance_id=i.id OR r.previous_instance_id=i.id)
    AND NOT EXISTS (SELECT FROM public.requirement_migration_retirements r WHERE r.instance_id=i.id)
    AND NOT EXISTS (SELECT FROM public.cloud_files f WHERE f.instance_id=i.id AND f.requirement_id IS NOT NULL)
    AND NOT EXISTS (SELECT FROM public.cloud_file_operations o WHERE o.instance_id=i.id AND o.requirement_id IS NOT NULL)
    AND NOT EXISTS (SELECT FROM public.requirement_status rs WHERE rs.instance_id=i.id)
    AND NOT EXISTS (SELECT FROM public.instance_logs l WHERE l.instance_id=i.id AND
      (assistant_plan_private.managed(CASE WHEN jsonb_typeof(l.details)='object' THEN l.details END) OR
       assistant_plan_private.managed(CASE WHEN jsonb_typeof(l.tool_args)='object' THEN l.tool_args END)));
$$;

CREATE FUNCTION assistant_plan_private.orphan_busy(i public.remote_instances,p uuid,a uuid,k uuid) RETURNS boolean
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  PERFORM FROM public.instance_nodes n WHERE n.instance_id=i.id ORDER BY n.id FOR SHARE NOWAIT;
  PERFORM FROM public.assistant_workspaces w WHERE w.instance_id=i.id FOR SHARE NOWAIT;
  PERFORM FROM public.instance_pending_work w WHERE w.instance_id=i.id ORDER BY w.id FOR SHARE NOWAIT;
  RETURN i.provider_instance_id IS NOT NULL OR coalesce(i.metadata->>'active_sandbox_id',i.metadata->>'sandbox_id',
      i.configuration->>'active_sandbox_id',i.configuration->>'sandbox_id') IS NOT NULL
    OR EXISTS (SELECT FROM public.instance_nodes n WHERE n.instance_id=i.id AND n.status IN ('running','in_progress','active'))
    OR EXISTS (SELECT FROM public.assistant_workspaces w WHERE w.instance_id=i.id AND
      (w.site_id IS DISTINCT FROM i.site_id OR w.lease_token IS NOT NULL OR w.lease_expires_at IS NOT NULL))
    OR EXISTS (SELECT FROM public.instance_pending_work w WHERE w.instance_id=i.id AND w.status IN ('claimed','pending'))
    OR EXISTS (SELECT FROM assistant_plan_private.receipts r WHERE r.instance_id=i.id AND r.outcome='start_requested')
    OR EXISTS (SELECT FROM assistant_plan_private.bindings b WHERE b.plan_id=p)
    OR EXISTS (SELECT FROM public.instance_logs l WHERE l.instance_id=i.id AND l.id<>a AND l.log_type='user_action' AND l.details->>'status'='running')
    OR EXISTS (SELECT FROM public.instance_plans q WHERE q.instance_id=i.id AND
      (q.site_id IS DISTINCT FROM i.site_id OR coalesce(q.metadata->>'active_sandbox_id',q.metadata->>'sandbox_id') IS NOT NULL
      OR (q.id<>p AND (q.status IN ('active','in_progress') OR (q.status='pending' AND assistant_plan_private.orphan_pristine(q) IS NOT TRUE)))
      OR EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(q.steps)='array' THEN q.steps ELSE '[]' END) x
        WHERE coalesce(x->>'sandbox_id',x->>'active_sandbox_id',x#>>'{metadata,sandbox_id}',x#>>'{metadata,active_sandbox_id}') IS NOT NULL
        OR (assistant_plan_private.unsafe_step(x) AND NOT (q.id=p AND k IS NOT NULL AND x->>'status'='in_progress'
          AND coalesce(x#>'{result,assistant_execution}' @> jsonb_build_object('version',1,'state','running','orphan_plan_claim_id',k),false)))
        OR (q.id=p AND x->>'status'='in_progress' AND x#>>'{result,assistant_execution,orphan_plan_claim_id}' IS DISTINCT FROM k::text))));
END $$;

-- Mutations serialize with Ask/requirement admission on the parent before locking
-- siblings. Use NOWAIT while called from a plan write (already has the child lock).
CREATE FUNCTION assistant_plan_private.orphan_allowed(q assistant_plan_private.orphans, phase text) RETURNS boolean
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE i public.remote_instances; p public.instance_plans;
BEGIN
  IF q.plan_id IS NULL OR current_setting('transaction_isolation')<>'read committed' OR
    assistant_plan_private.can_control(q.site_id,q.user_id,'start') IS NOT TRUE THEN RETURN false; END IF;
  SELECT * INTO i FROM public.remote_instances WHERE (id,site_id,user_id)=(q.instance_id,q.site_id,q.user_id)
    AND NOT is_archived AND status IN ('pending','running','uninstantiated') FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM FROM public.instance_plans s WHERE s.instance_id=i.id ORDER BY s.id FOR UPDATE NOWAIT;
  SELECT * INTO p FROM public.instance_plans WHERE (id,instance_id,site_id,user_id)=(q.plan_id,i.id,i.site_id,i.user_id);
  IF NOT FOUND THEN RETURN false; END IF;
  -- The producer's protected binding is pinned at birth. Re-read it after the
  -- parent/plan locks; e.g. a concurrent edit may have retired the queue row.
  IF NOT EXISTS (SELECT FROM assistant_plan_private.orphans z WHERE z.plan_id=q.plan_id AND z.action_id=q.action_id
    AND z.claim_id IS NOT DISTINCT FROM q.claim_id) THEN RETURN false; END IF;
  IF phase='enqueue' THEN
    IF assistant_plan_private.action_admitted(i.site_id,i.id,i.user_id,q.action_id,true) IS NOT TRUE THEN RETURN false; END IF;
  ELSE
    -- A stop, erased/replaced action, recovery, or unanswered request does not hand off.
    PERFORM FROM connector_result_private.record_turn_heads h JOIN public.instance_logs l
      ON (l.instance_id,l.id,l.created_at)=(h.instance_id,h.action_id,h.created_at)
      WHERE (l.id,l.site_id,l.instance_id,l.user_id)=(q.action_id,i.site_id,i.id,i.user_id) AND l.trusted_user_action
        AND l.log_type='user_action' AND l.details->>'status'='completed'
        AND l.details->'assistant_recovery' @> '{"inFlight":false}' AND NOT (l.details->'assistant_recovery' ?| ARRAY['waitingPlanId','inFlightKind'])
        AND assistant_plan_private.fresh_turn(l.details || '{"status":"running"}'::jsonb,false) IS TRUE FOR SHARE OF h,l NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  IF phase='active' THEN
    IF q.claim_id IS NULL OR p.status IS DISTINCT FROM 'in_progress' OR p.started_at IS NULL THEN RETURN false; END IF;
  ELSIF q.claim_id IS NOT NULL OR p.status IS DISTINCT FROM 'pending' OR assistant_plan_private.orphan_pristine(p) IS NOT TRUE THEN
    RETURN false;
  END IF;
  RETURN assistant_plan_private.orphan_standalone(i,p) AND NOT assistant_plan_private.orphan_busy(i,p.id,q.action_id,q.claim_id);
EXCEPTION WHEN lock_not_available OR deadlock_detected OR serialization_failure OR SQLSTATE 'PT409' THEN RETURN false;
END $$;

CREATE FUNCTION public.enqueue_ready_orphan_plan(p_plan_id uuid,p_site_id uuid,p_instance_id uuid,p_user_id uuid,p_action_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='250ms' AS $$
DECLARE q assistant_plan_private.orphans;
BEGIN
  SELECT * INTO q FROM assistant_plan_private.orphans WHERE (plan_id,site_id,instance_id,user_id,action_id)=
    (p_plan_id,p_site_id,p_instance_id,p_user_id,p_action_id);
  IF assistant_plan_private.orphan_allowed(q,'enqueue') IS NOT TRUE THEN RETURN false; END IF;
  UPDATE assistant_plan_private.orphans SET ready_at=coalesce(ready_at,clock_timestamp())
    WHERE plan_id=q.plan_id AND action_id=q.action_id AND claim_id IS NULL;
  RETURN FOUND;
END $$;
-- Advance the scan, not the claim. Inspect at most 64 queue rows per tick, in
-- index order, so neither a wall of denied rows nor a lost dispatch starves later work.
CREATE TABLE assistant_plan_private.orphan_scan (
  singleton boolean PRIMARY KEY CHECK(singleton), after_time timestamptz NOT NULL, after_id uuid NOT NULL
);
ALTER TABLE assistant_plan_private.orphan_scan ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_plan_private.orphan_scan FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO assistant_plan_private.orphan_scan VALUES(true,'-infinity','00000000-0000-0000-0000-000000000000');
CREATE FUNCTION public.list_ready_orphan_plans() RETURNS SETOF uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' SET lock_timeout='250ms' AS $$
DECLARE c assistant_plan_private.orphan_scan; q assistant_plan_private.orphans;
  max_time timestamptz; max_id uuid; inspected int:=0; emitted int:=0;
BEGIN
  SELECT * INTO c FROM assistant_plan_private.orphan_scan WHERE singleton FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  -- Seek from the cursor and wrap once. Both halves use the partial queue index.
  FOR part IN 1..2 LOOP
    FOR q IN SELECT z.* FROM assistant_plan_private.orphans z WHERE z.ready_at IS NOT NULL AND z.claim_id IS NULL
      AND (z.ready_at,z.plan_id) > (CASE WHEN part=1 THEN c.after_time ELSE '-infinity'::timestamptz END,
        CASE WHEN part=1 THEN c.after_id ELSE '00000000-0000-0000-0000-000000000000'::uuid END)
      AND (part=1 OR (z.ready_at,z.plan_id)<=(c.after_time,c.after_id)) ORDER BY z.ready_at,z.plan_id LIMIT (64-inspected) LOOP
      inspected:=inspected+1; max_time:=q.ready_at; max_id:=q.plan_id;
      -- Reject stale heads before acquiring any authority locks.
      IF EXISTS (SELECT FROM connector_result_private.record_turn_heads h JOIN public.instance_logs l ON l.id=h.action_id
        WHERE (h.instance_id,h.action_id)=(q.instance_id,q.action_id) AND l.details->>'status'='completed') THEN
        IF assistant_plan_private.orphan_allowed(q,'list') THEN RETURN NEXT q.plan_id; emitted:=emitted+1; END IF;
      END IF;
      EXIT WHEN emitted>=5 OR inspected>=64;
    END LOOP;
    EXIT WHEN emitted>=5 OR inspected>=64;
  END LOOP;
  IF inspected>0 THEN UPDATE assistant_plan_private.orphan_scan SET after_time=max_time, after_id=max_id WHERE singleton; END IF;
END $$;
CREATE FUNCTION public.claim_ready_orphan_plan(p_plan_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='250ms' AS $$
DECLARE q assistant_plan_private.orphans; token uuid:=gen_random_uuid();
BEGIN
  SELECT * INTO q FROM assistant_plan_private.orphans WHERE plan_id=p_plan_id AND ready_at IS NOT NULL AND claim_id IS NULL;
  IF assistant_plan_private.orphan_allowed(q,'claim') IS NOT TRUE THEN RETURN NULL; END IF;
  UPDATE assistant_plan_private.orphans SET claim_id=token WHERE plan_id=q.plan_id AND action_id=q.action_id AND claim_id IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.instance_plans SET status='in_progress',started_at=clock_timestamp(),updated_at=clock_timestamp()
    WHERE id=q.plan_id AND status='pending' AND started_at IS NULL;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM public.instance_plans WHERE id=q.plan_id AND status='in_progress' AND started_at IS NOT NULL) THEN
    RAISE check_violation USING MESSAGE='Orphan plan transition not acknowledged'; END IF;
  RETURN jsonb_build_object('plan_id',q.plan_id,'site_id',q.site_id,'instance_id',q.instance_id,'user_id',q.user_id,'claim_id',token);
END $$;
CREATE FUNCTION public.orphan_plan_claim_active(p_plan_id uuid,p_claim_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' SET lock_timeout='250ms' AS $$
  SELECT EXISTS (SELECT FROM assistant_plan_private.orphans q WHERE q.plan_id=p_plan_id AND q.claim_id=p_claim_id
    AND assistant_plan_private.orphan_allowed(q,'active'));
$$;

-- Pin the admitted definition by observing every update, rather than duplicating
-- prompts. An edit, stop, manual start or reset permanently withdraws an unclaimed
-- plan. Only the producer's blocked -> pending publication is an allowed transition.
CREATE FUNCTION assistant_plan_private.guard_orphan_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='250ms' AS $$
DECLARE q assistant_plan_private.orphans; x jsonb; y jsonb;
  runtime text[]:=ARRAY['status','result','started_at','completed_at','updated_at','actual_output','error_message','duration_seconds','retry_count','artifacts'];
BEGIN
  SELECT * INTO q FROM assistant_plan_private.orphans WHERE plan_id=OLD.id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF q.claim_id IS NULL THEN
    IF to_jsonb(NEW)-ARRAY['updated_at','status'] IS DISTINCT FROM to_jsonb(OLD)-ARRAY['updated_at','status'] OR
      (NEW.status IS DISTINCT FROM OLD.status AND NOT (assistant_plan_private.orphan_server() AND OLD.status='blocked' AND NEW.status='pending')) THEN
      DELETE FROM assistant_plan_private.orphans WHERE plan_id=q.plan_id;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status='pending' AND NEW.status='in_progress' AND OLD.started_at IS NULL THEN RETURN NEW; END IF; -- atomic claim above
  NEW.updated_at:=greatest(clock_timestamp(),OLD.updated_at+interval '1 microsecond');
  IF EXISTS (SELECT FROM assistant_plan_private.bindings WHERE plan_id=q.plan_id) OR (NEW.status IN ('paused','cancelled') AND
    to_jsonb(NEW)-ARRAY['status','updated_at','completed_at','completion_reason']=to_jsonb(OLD)-ARRAY['status','updated_at','completed_at','completion_reason']) THEN
    -- Manual controls retain their own independent write fence; no new auto-admission.
    DELETE FROM assistant_plan_private.orphans WHERE plan_id=q.plan_id;
    RETURN NEW;
  END IF;
  IF NOT assistant_plan_private.orphan_server() OR assistant_plan_private.orphan_allowed(q,'active') IS NOT TRUE THEN
    RAISE insufficient_privilege USING MESSAGE='Active orphan plan claim required'; END IF;
  IF NEW.status NOT IN ('in_progress','completed','failed','paused') OR to_jsonb(NEW)-ARRAY['status','updated_at','steps','steps_completed',
    'progress_percentage','completed_at','completion_reason','error_message'] IS DISTINCT FROM to_jsonb(OLD)-ARRAY['status','updated_at',
    'steps','steps_completed','progress_percentage','completed_at','completion_reason','error_message'] OR
    jsonb_typeof(NEW.steps) IS DISTINCT FROM 'array' OR jsonb_array_length(NEW.steps)<>jsonb_array_length(OLD.steps) THEN
    RAISE check_violation USING MESSAGE='Claimed plan definition is immutable'; END IF;
  FOR x,y IN SELECT o.value,n.value FROM jsonb_array_elements(OLD.steps) WITH ORDINALITY o
    JOIN jsonb_array_elements(NEW.steps) WITH ORDINALITY n USING (ordinality) WHERE o.value<>n.value LOOP
    IF x-runtime IS DISTINCT FROM y-runtime OR coalesce(x->>'status','') NOT IN ('pending','in_progress') OR
      coalesce(y->>'status','') NOT IN ('in_progress','completed','failed') OR (y->>'status'='in_progress' AND
      ((y#>'{result,assistant_execution}' @> jsonb_build_object('version',1,'orphan_plan_claim_id',q.claim_id)) IS NOT TRUE
      OR coalesce(y#>>'{result,assistant_execution,state}','') NOT IN ('running','exhausted'))) THEN
      RAISE check_violation USING MESSAGE='Claimed step requires the current execution checkpoint'; END IF;
  END LOOP;
  IF NEW.status<>'in_progress' THEN DELETE FROM assistant_plan_private.orphans WHERE plan_id=q.plan_id; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER zz_orphan_plan_guard BEFORE UPDATE ON public.instance_plans FOR EACH ROW
  EXECUTE FUNCTION assistant_plan_private.guard_orphan_update();

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant_plan_private FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.enqueue_ready_orphan_plan(uuid,uuid,uuid,uuid,uuid),public.list_ready_orphan_plans(),
  public.claim_ready_orphan_plan(uuid),public.orphan_plan_claim_active(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.enqueue_ready_orphan_plan(uuid,uuid,uuid,uuid,uuid),public.list_ready_orphan_plans(),
  public.claim_ready_orphan_plan(uuid),public.orphan_plan_claim_active(uuid,uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
