-- A settled native stop report is not a manual cancel command, and an active
-- execution is not cancel authority. Never replay a start command, impersonate
-- the actor, or grant writers access to any private binding. No data backfill.
BEGIN;
SET LOCAL lock_timeout='5s';

-- Unreleased candidate. Never silently layer this contract on an installed v1.
DO $$ BEGIN
  IF to_regprocedure('public.cancel_assistant_plan_execution(uuid,uuid,uuid,uuid,uuid,uuid,text,timestamptz,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected prior cancel RPC: stop and review the installed version'; END IF;
END $$;

-- Only a protected Ask birth can enter this state machine. Never reconstruct
-- eligibility from a current public row, even one that looks brand new. Any
-- unexpected write permanently withdraws it (including an edit followed by a reset).
CREATE TABLE assistant_plan_private.first_turn_candidates (
  plan_id uuid PRIMARY KEY REFERENCES public.instance_plans ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  phase text NOT NULL CHECK (phase IN ('born','started','first_turn')),
  step_id text, execution_id uuid, is_orphan boolean
);
ALTER TABLE assistant_plan_private.first_turn_candidates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_plan_private.first_turn_candidates FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION assistant_plan_private.observe_cancel_origin() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c assistant_plan_private.first_turn_candidates; x jsonb; cp jsonb; run_id uuid; orphan boolean;
BEGIN
  IF TG_OP='INSERT' THEN
    -- The model/HTTP author cannot set either enrollment. The manual host
    -- supplies its admitted action on INSERT only; never expose it as plan data.
    IF NEW.metadata ? 'assistant_cancel_birth' THEN
      IF assistant_plan_private.orphan_server() IS NOT TRUE THEN RAISE insufficient_privilege; END IF;
      run_id := (NEW.metadata->>'assistant_cancel_birth')::uuid;
      NEW.metadata := NEW.metadata-'assistant_cancel_birth';
    ELSIF NEW.metadata ? 'orphan_plan_action_id' THEN
      run_id := (NEW.metadata->>'orphan_plan_action_id')::uuid;
    END IF;
    IF run_id IS NOT NULL AND NEW.status IN ('pending','blocked') AND assistant_plan_private.orphan_server()
      AND assistant_plan_private.orphan_pristine(NEW) AND assistant_plan_private.action_admitted(NEW.site_id,NEW.instance_id,NEW.user_id,run_id,true) THEN
      INSERT INTO assistant_plan_private.first_turn_candidates(plan_id,phase) VALUES(NEW.id,'born');
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO c FROM assistant_plan_private.first_turn_candidates WHERE plan_id=OLD.id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF assistant_plan_private.orphan_server() AND c.phase='born' AND OLD.status='blocked' AND NEW.status='pending'
    AND to_jsonb(OLD)-ARRAY['updated_at','status']=to_jsonb(NEW)-ARRAY['updated_at','status'] THEN RETURN NEW; END IF;
  IF assistant_plan_private.orphan_server() AND c.phase='born' AND OLD.status='pending' AND NEW.status='in_progress'
    AND to_jsonb(OLD)-ARRAY['updated_at','started_at','status']=to_jsonb(NEW)-ARRAY['updated_at','started_at','status'] THEN
    SELECT claim_id INTO run_id FROM assistant_plan_private.orphans WHERE plan_id=OLD.id AND claim_id IS NOT NULL;
    orphan := FOUND;
    IF NOT orphan THEN SELECT action_id INTO run_id FROM assistant_plan_private.bindings WHERE plan_id=OLD.id AND status='in_progress'; END IF;
    IF run_id IS NOT NULL THEN
      UPDATE assistant_plan_private.first_turn_candidates SET phase='started',execution_id=run_id,is_orphan=orphan WHERE plan_id=OLD.id;
      RETURN NEW;
    END IF;
  END IF;
  IF assistant_plan_private.orphan_server() AND c.phase='started' AND NEW.status='in_progress'
    AND to_jsonb(OLD)-ARRAY['steps','updated_at']=to_jsonb(NEW)-ARRAY['steps','updated_at'] AND jsonb_typeof(NEW.steps)='array' THEN
    -- Exactly one pristine step entered its first execution. No other result,
    -- sibling mutation, effect gate, resumed turn or unknown marker is accepted.
    FOR x IN SELECT value FROM jsonb_array_elements(NEW.steps) WHERE value->>'status'='in_progress' LOOP
      cp := x#>'{result,assistant_execution}';
      IF x->'result'=jsonb_build_object('assistant_execution',cp) AND x->>'actual_output' IS NULL AND x->>'error_message' IS NULL
        AND x->>'completed_at' IS NULL AND ((NOT c.is_orphan AND cp=jsonb_build_object('version',1,'state','running',
          'resultContractVersion',2,'plan_control_action_id',c.execution_id)) OR (c.is_orphan AND jsonb_typeof(cp->'messages')='array'
          AND jsonb_array_length(cp->'messages')=1 AND cp#>>'{messages,0,role}'='user' AND jsonb_typeof(cp#>'{messages,0,content}')='string'
          AND cp-'messages'=jsonb_build_object('version',1,'state','exhausted','resultContractVersion',2,'orphan_plan_claim_id',c.execution_id,'turns',0)))
        AND EXISTS (SELECT FROM jsonb_array_elements(OLD.steps) WITH ORDINALITY s(v,n) WHERE v->>'id'=x->>'id'
          AND x-ARRAY['status','result','started_at','updated_at','completed_at','actual_output','error_message','metadata']
            =v-ARRAY['status','result','started_at','updated_at','completed_at','actual_output','error_message','metadata']
          AND coalesce(x->'metadata','{}')=coalesce(v->'metadata','{}') AND NEW.steps=jsonb_set(OLD.steps,ARRAY[(n-1)::text],x)) THEN
        UPDATE assistant_plan_private.first_turn_candidates SET phase='first_turn',step_id=x->>'id' WHERE plan_id=OLD.id;
        RETURN NEW;
      END IF;
    END LOOP;
  END IF;
  DELETE FROM assistant_plan_private.first_turn_candidates WHERE plan_id=OLD.id;
  RETURN NEW;
END $$;
-- Deferred only for this private FK: the BEFORE INSERT trigger strips the
-- host-only input before any public reader sees the plan; a failed INSERT
-- cannot leave a detached origin.
REVOKE ALL ON FUNCTION assistant_plan_private.observe_cancel_origin() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER standalone_cancel_birth BEFORE INSERT ON public.instance_plans FOR EACH ROW
  WHEN (NEW.metadata ?| ARRAY['assistant_cancel_birth','orphan_plan_action_id']) EXECUTE FUNCTION assistant_plan_private.observe_cancel_origin();
CREATE TRIGGER zzz_standalone_cancel_origin AFTER UPDATE ON public.instance_plans FOR EACH ROW EXECUTE FUNCTION assistant_plan_private.observe_cancel_origin();

-- A generic/legacy service-role writer is not an execution receipt. Use an
-- caller-role WHEN filter so the existing owner-definer manager/Ask routines and v2
-- keep their own independent authorities. Check protected admissions only;
-- never consult model-supplied managed/standalone tags to exempt an execution.
CREATE FUNCTION assistant_plan_private.block_unreceipted_cancel() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF (EXISTS (SELECT FROM assistant_plan_private.bindings WHERE plan_id=OLD.id AND status='in_progress')
    OR EXISTS (SELECT FROM assistant_plan_private.orphans WHERE plan_id=OLD.id AND claim_id IS NOT NULL)) AND (
    (NEW.status='cancelled' AND OLD.status IS DISTINCT FROM NEW.status) OR
    (NEW.steps IS DISTINCT FROM OLD.steps AND EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.steps)='array'
      THEN NEW.steps ELSE '[]' END) x WHERE x->>'status' IN ('cancelled','canceled') AND NOT EXISTS
      (SELECT FROM jsonb_array_elements(OLD.steps) y WHERE y=x)))) THEN
    RAISE check_violation USING MESSAGE='Active standalone cancellation requires a scoped RPC'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION assistant_plan_private.block_unreceipted_cancel() FROM PUBLIC,anon,authenticated,service_role;
-- The WHEN clause is evaluated by the UPDATE, before entering the definer
-- trigger. Normal API writes run as service_role; authorized RPCs execute as
-- their trusted owner, not as the caller's JWT role.
CREATE TRIGGER aa_standalone_cancel_authority BEFORE UPDATE OF steps,status ON public.instance_plans FOR EACH ROW
  WHEN (current_user IN ('authenticated','anon','service_role')) EXECUTE FUNCTION assistant_plan_private.block_unreceipted_cancel();

-- A cancellation retires the live orphan claim. Keep its exact identity on
-- the protected terminal binding, not in editable metadata or reason text.
ALTER TABLE assistant_plan_private.bindings
  ADD COLUMN cancelled_claim_id uuid, ADD COLUMN cancelled_step_id text,
  ADD CHECK ((cancelled_claim_id IS NULL AND cancelled_step_id IS NULL) OR
    (cancelled_claim_id IS NOT NULL AND cancelled_step_id IS NOT NULL AND status='cancelled'));

CREATE FUNCTION public.read_orphan_plan_cancellation(p_plan_id uuid, p_site_id uuid, p_instance_id uuid,
  p_user_id uuid, p_claim_id uuid, p_step_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS (SELECT FROM assistant_plan_private.bindings b JOIN public.instance_plans p ON p.id=b.plan_id
    WHERE (p.id,p.site_id,p.instance_id,p.user_id,p.status)=(p_plan_id,p_site_id,p_instance_id,p_user_id,'cancelled')
      AND (b.status,b.cancelled_claim_id,b.cancelled_step_id)=('cancelled',p_claim_id,p_step_id));
$$;
REVOKE ALL ON FUNCTION public.read_orphan_plan_cancellation(uuid,uuid,uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.read_orphan_plan_cancellation(uuid,uuid,uuid,uuid,uuid,text) TO service_role;

CREATE FUNCTION public.cancel_assistant_plan_execution_v2(
  p_plan_id uuid, p_site_id uuid, p_instance_id uuid, p_user_id uuid,
  p_action_id uuid, p_claim_id uuid, p_step_id text, p_expected_updated_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='2s' AS $$
DECLARE
  p public.instance_plans; q assistant_plan_private.orphans; receipt jsonb; i public.remote_instances; n integer;
  step jsonb; cp jsonb; next_steps jsonb; now_at timestamptz; reason text;
  identity jsonb := jsonb_build_object('plan_id',p_plan_id,'step_id',p_step_id,'execution_id',coalesce(p_claim_id,p_action_id));
  conflict constant jsonb := identity || '{"outcome":"conflict"}';
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' OR num_nonnulls(p_action_id,p_claim_id)<>1
    OR num_nulls(p_plan_id,p_site_id,p_instance_id,p_user_id,p_step_id,p_expected_updated_at)>0
    OR btrim(p_step_id)='' THEN RETURN conflict; END IF;

  IF NOT EXISTS (SELECT FROM assistant_plan_private.first_turn_candidates c JOIN public.instance_plans p0 ON p0.id=c.plan_id WHERE
    (p0.id,p0.site_id,p0.instance_id,p0.user_id,p0.status,p0.updated_at)=(p_plan_id,p_site_id,p_instance_id,p_user_id,'in_progress',p_expected_updated_at)
    AND (c.phase,c.step_id,c.execution_id,c.is_orphan)=('first_turn',p_step_id,coalesce(p_claim_id,p_action_id),p_claim_id IS NOT NULL)) THEN RETURN conflict; END IF;
  -- Lock scoped parents before checking absence of FK children. Reject any
  -- workflow association, including existing rows referencing another instance.
  SELECT * INTO i FROM public.remote_instances WHERE (id,site_id,user_id)=(p_instance_id,p_site_id,p_user_id) FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN conflict; END IF;
  SELECT * INTO p FROM public.instance_plans WHERE (id,site_id,instance_id,user_id)=(p_plan_id,p_site_id,i.id,p_user_id) FOR UPDATE NOWAIT;
  IF NOT FOUND OR EXISTS (SELECT FROM public.instance_plans WHERE instance_id=i.id AND id<>p.id) THEN RETURN conflict; END IF;
  PERFORM FROM public.instance_logs WHERE instance_id=i.id ORDER BY id LIMIT 257 FOR UPDATE NOWAIT;
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n>256 OR EXISTS (SELECT FROM public.instance_nodes WHERE instance_id=i.id) OR EXISTS (SELECT FROM public.assistant_workspaces WHERE instance_id=i.id)
    OR EXISTS (SELECT FROM public.instance_pending_work WHERE instance_id=i.id) OR EXISTS (SELECT FROM public.cloud_files WHERE instance_id=i.id)
    OR EXISTS (SELECT FROM public.requirement_harness_decisions WHERE instance_id=i.id) OR EXISTS (SELECT FROM public.catalog_item_requirements WHERE instance_id=i.id)
    OR EXISTS (SELECT FROM public.requirement_migration_reconciliations WHERE instance_id=i.id) OR EXISTS (SELECT FROM public.requirement_migration_execution_handoffs WHERE instance_id=i.id)
    OR EXISTS (SELECT FROM public.requirement_user_action_receipts r JOIN public.instance_logs l ON l.id=r.action_id WHERE l.instance_id=i.id) THEN RETURN conflict; END IF;
  IF assistant_plan_private.orphan_standalone(i,p) IS NOT TRUE THEN RETURN conflict; END IF;
  IF p_claim_id IS NOT NULL THEN
    SELECT * INTO q FROM assistant_plan_private.orphans WHERE (plan_id,site_id,instance_id,user_id,claim_id)=
      (p_plan_id,p_site_id,p_instance_id,p_user_id,p_claim_id);
    IF NOT FOUND THEN RETURN conflict; END IF;
    IF assistant_plan_private.orphan_allowed(q,'active') IS NOT TRUE THEN RETURN conflict; END IF;
  ELSE
    receipt := assistant_plan_private.control(p_site_id,p_instance_id,p_user_id,p_action_id,NULL,NULL,true);
    IF receipt IS DISTINCT FROM assistant_plan_private.result('start_requested',p_plan_id) THEN RETURN conflict; END IF;
  END IF;
  SELECT * INTO p FROM public.instance_plans WHERE (id,site_id,instance_id,user_id,status,updated_at)=
    (p_plan_id,p_site_id,p_instance_id,p_user_id,'in_progress',p_expected_updated_at);
  IF NOT FOUND OR jsonb_typeof(p.steps) IS DISTINCT FROM 'array' THEN RETURN conflict; END IF;
  IF NOT EXISTS (SELECT FROM assistant_plan_private.first_turn_candidates WHERE
    (plan_id,phase,step_id,execution_id,is_orphan)=(p.id,'first_turn',p_step_id,coalesce(p_claim_id,p_action_id),p_claim_id IS NOT NULL)) THEN RETURN conflict; END IF;
  -- first_turn is invalidated by *every* subsequent plan update, even if the
  -- transaction clock does not advance. Assert the current shape as well.
  SELECT x INTO step FROM jsonb_array_elements(p.steps) x WHERE x->>'id'=p_step_id AND x->>'status'='in_progress';
  cp := step#>'{result,assistant_execution}';
  IF cp IS NULL OR (p_claim_id IS NULL AND cp IS DISTINCT FROM jsonb_build_object('version',1,'resultContractVersion',2,
    'state','running','plan_control_action_id',p_action_id)) OR (p_claim_id IS NOT NULL AND cp-'messages' IS DISTINCT FROM
    jsonb_build_object('version',1,'resultContractVersion',2,'turns',0,'state','exhausted','orphan_plan_claim_id',p_claim_id)) THEN RETURN conflict; END IF;

  -- Crucially, an otherwise valid collaborator execution may pause, but cannot
  -- cancel. Use the very same actor-explicit role/seat/location policy as Ask.
  IF assistant_plan_private.can_control(p_site_id,p_user_id,'cancel') IS NOT TRUE THEN
    RETURN identity || '{"outcome":"denied"}'::jsonb;
  END IF;
  now_at := clock_timestamp();
  reason := 'Cancelled before any step operation.';
  SELECT jsonb_agg(CASE WHEN x->>'status' IN ('pending','in_progress','paused','blocked') THEN
    x || jsonb_build_object('status','cancelled','cancelled_at',now_at,'cancellation_reason',reason) ||
      CASE WHEN x->>'id'=p_step_id THEN jsonb_build_object('result',NULL) ELSE '{}'::jsonb END
    ELSE x END ORDER BY ord) INTO next_steps FROM jsonb_array_elements(p.steps) WITH ORDINALITY st(x,ord);

  -- Take the non-FK ownership fence LAST, after locking the actual execution,
  -- role, head and plan. Reject busy tables; cap residual DDL/trigger lock
  -- waits. PostgREST invokes one RPC per transaction. Don't call this from a
  -- long-lived SQL transaction, which could retain locks after the RPC.
  PERFORM FROM assistant_plan_private.bindings WHERE plan_id=p.id FOR UPDATE NOWAIT;
  PERFORM FROM assistant_plan_private.orphans WHERE plan_id=p.id FOR UPDATE NOWAIT;
  PERFORM set_config('lock_timeout','25ms',true);
  LOCK TABLE public.requirements,public.requirement_archived_runner_reassignments,public.requirement_cron_cycle_outcomes,
    public.cloud_file_operations IN SHARE MODE NOWAIT;
  IF EXISTS (SELECT FROM public.requirements WHERE lower(metadata->>'runner_instance_id')=i.id::text OR lower(metadata->>'assistant_origin_instance_id')=i.id::text)
    OR EXISTS (SELECT FROM public.requirement_archived_runner_reassignments WHERE instance_id=i.id OR previous_instance_id=i.id)
    OR EXISTS (SELECT FROM public.requirement_cron_cycle_outcomes WHERE runner_instance_id=i.id)
    OR EXISTS (SELECT FROM public.cloud_file_operations WHERE instance_id=i.id AND requirement_id IS NOT NULL) THEN RETURN conflict; END IF;

  -- Bind under the locks BEFORE the terminal update, just as pause_orphan_plan
  -- does. The existing write fences protect completed evidence, retire the
  -- claim, and preclude later resumption; never relax or disable a trigger.
  IF p_claim_id IS NULL THEN
    UPDATE assistant_plan_private.bindings SET status='cancelled' WHERE (plan_id,action_id,status)=(p.id,p_action_id,'in_progress');
  ELSE
    INSERT INTO assistant_plan_private.bindings(plan_id,action_id,status,cancelled_claim_id,cancelled_step_id)
      VALUES(p.id,q.action_id,'cancelled',p_claim_id,p_step_id)
      ON CONFLICT (plan_id) DO NOTHING;
  END IF;
  IF NOT FOUND THEN RETURN conflict; END IF;
  UPDATE public.instance_plans SET status='cancelled',steps=next_steps,updated_at=now_at,completed_at=now_at,completion_reason=reason
    WHERE id=p.id AND updated_at=p_expected_updated_at;
  -- Production's BEFORE UPDATE trigger sets updated_at to CURRENT_TIMESTAMP
  -- (transaction start). It is not a commit clock. The exact CAS above and
  -- terminal state + binding under lock, not a timestamp ordering, confirm it.
  IF NOT FOUND OR NOT EXISTS (SELECT FROM public.instance_plans WHERE (id,site_id,instance_id,user_id,status,steps,completed_at,completion_reason)=
    (p.id,p.site_id,p.instance_id,p.user_id,'cancelled',next_steps,now_at,reason))
    OR EXISTS (SELECT FROM assistant_plan_private.orphans WHERE plan_id=p.id) OR NOT EXISTS (SELECT FROM assistant_plan_private.bindings
      WHERE (plan_id,action_id,status)=(p.id,coalesce(p_action_id,q.action_id),'cancelled')) THEN
    RAISE check_violation USING MESSAGE='Execution cancellation not acknowledged'; END IF;
  RETURN identity || '{"outcome":"cancelled"}'::jsonb;
EXCEPTION WHEN lock_not_available OR deadlock_detected OR serialization_failure OR SQLSTATE 'PT409' THEN RETURN conflict;
END $$;
REVOKE ALL ON FUNCTION public.cancel_assistant_plan_execution_v2(uuid,uuid,uuid,uuid,uuid,uuid,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.cancel_assistant_plan_execution_v2(uuid,uuid,uuid,uuid,uuid,uuid,text,timestamptz) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
