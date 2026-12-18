-- Forward-only. No backfill: a legacy in-flight step has no safe restart point.
BEGIN;
SET LOCAL lock_timeout='5s';
CREATE SCHEMA workflow_turn_private;
REVOKE ALL ON SCHEMA workflow_turn_private FROM PUBLIC,anon,authenticated,service_role;

-- One open step per materialized run. Nothing in user-editable plan JSON is a
-- permit to replay effects. Even a new claim cannot restart a running turn.
CREATE TABLE workflow_turn_private.checkpoints (
  plan_id uuid PRIMARY KEY REFERENCES public.instance_plans(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  site_id uuid NOT NULL, instance_id uuid NOT NULL, user_id uuid NOT NULL,
  step_id text NOT NULL, binding text NOT NULL, version bigint NOT NULL CHECK(version > 0),
  phase text NOT NULL CHECK(phase IN ('running','ready','reported')),
  owner_token uuid NOT NULL, ciphertext text, paused_at_revision timestamptz,
  stop_reason text CHECK(stop_reason IN ('credit_exhausted','plan_context_overflow','provider_rejected')),
  resume_authorized boolean NOT NULL DEFAULT false,
  CHECK(phase='running' OR ciphertext IS NOT NULL)
);
ALTER TABLE workflow_turn_private.checkpoints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON workflow_turn_private.checkpoints FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION workflow_turn_private.lock_owner(p_plan uuid, p_token uuid)
RETURNS public.workflow_runs LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r public.workflow_runs; p public.instance_plans;
BEGIN
  SELECT * INTO STRICT r FROM public.workflow_runs w WHERE w.run_plan_id=p_plan
    AND w.claim_token=p_token AND w.status='in_progress' AND w.claim_expires_at>clock_timestamp() FOR UPDATE;
  SELECT * INTO STRICT p FROM public.instance_plans WHERE id=p_plan FOR UPDATE;
  IF r.user_id IS NULL OR (r.site_id,r.instance_id,r.user_id,r.template_plan_id) IS DISTINCT FROM
      (p.site_id,p.instance_id,p.user_id,p.parent_plan_id) OR p.metadata->'workflow_run' IS DISTINCT FROM 'true'::jsonb
      OR coalesce(p.metadata->'pre_response_only','false'::jsonb) <> 'false'::jsonb THEN
    RAISE EXCEPTION 'Workflow owner mismatch' USING ERRCODE='42501';
  END IF;
  RETURN r;
END $$;
REVOKE ALL ON FUNCTION workflow_turn_private.lock_owner(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.workflow_turn_checkpoint(p_plan uuid,p_token uuid,p_op text,p_step text,p_version bigint,p_binding text,p_ciphertext text,p_stop_reason text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $$
DECLARE r public.workflow_runs; c workflow_turn_private.checkpoints; p public.instance_plans; next_version bigint;
BEGIN
  r := workflow_turn_private.lock_owner(p_plan,p_token);
  SELECT * INTO STRICT p FROM public.instance_plans WHERE id=p_plan;
  SELECT * INTO c FROM workflow_turn_private.checkpoints WHERE plan_id=p_plan;
  IF c.plan_id IS NOT NULL AND (c.run_id,c.site_id,c.instance_id,c.user_id) IS DISTINCT FROM
      (r.id,r.site_id,r.instance_id,r.user_id) THEN RAISE EXCEPTION 'Workflow scope changed' USING ERRCODE='42501'; END IF;
  IF p_op='read' THEN
    IF c.plan_id IS NULL THEN RETURN NULL; END IF;
    IF p_step IS NOT NULL AND p_step<>c.step_id THEN RAISE EXCEPTION 'Another step owns this checkpoint'; END IF;
    RETURN jsonb_build_object('step_id',c.step_id,'phase',c.phase,'version',c.version,'binding',c.binding,
      'ciphertext',CASE WHEN c.phase <> 'running' THEN c.ciphertext ELSE NULL END,
      'stop_reason',c.stop_reason,'resume_authorized',c.resume_authorized);
  END IF;
  IF p_step IS NULL OR length(p_step) NOT BETWEEN 1 AND 500 OR p_version IS NULL OR p_version < 0
      OR coalesce(c.version,0)<>p_version OR (c.plan_id IS NOT NULL AND c.step_id<>p_step) THEN
    RAISE EXCEPTION 'Workflow checkpoint conflict' USING ERRCODE='40001';
  END IF;
  IF p_op='clear' AND c.phase='reported' THEN
    DELETE FROM workflow_turn_private.checkpoints WHERE plan_id=p_plan;
    RETURN 'true'::jsonb;
  END IF;
  IF p.status NOT IN ('pending','in_progress') OR p_binding IS NULL OR p_binding !~ '^[0-9a-f]{64}$'
      OR (c.plan_id IS NOT NULL AND c.binding<>p_binding)
      OR (SELECT count(*) FROM jsonb_array_elements(p.steps) s WHERE s->>'id'=p_step)<>1 THEN
    RAISE EXCEPTION 'Workflow step changed' USING ERRCODE='40001';
  END IF;
  next_version := p_version+1;
  IF p_op='begin' AND (c.plan_id IS NULL OR (c.phase='ready' AND (c.stop_reason IS NULL OR c.resume_authorized))) AND p_ciphertext IS NULL THEN
    IF NOT EXISTS(SELECT FROM jsonb_array_elements(p.steps) s WHERE s->>'id'=p_step AND s->>'status' IN ('pending','in_progress','failed')) THEN
      RAISE EXCEPTION 'Workflow step is not runnable';
    END IF;
    INSERT INTO workflow_turn_private.checkpoints AS cp(plan_id,run_id,site_id,instance_id,user_id,step_id,binding,version,phase,owner_token)
      VALUES(p_plan,r.id,r.site_id,r.instance_id,r.user_id,p_step,p_binding,next_version,'running',p_token)
      ON CONFLICT(plan_id) DO UPDATE SET version=EXCLUDED.version,phase='running',owner_token=p_token,
        stop_reason=NULL,resume_authorized=false,paused_at_revision=NULL;
  ELSIF p_op IN ('ready','reported') AND c.phase='running' AND c.owner_token=p_token AND p_ciphertext IS NOT NULL
      AND octet_length(p_ciphertext) BETWEEN 42 AND 33554432 AND p_ciphertext LIKE 'v1.%' THEN
    IF p_stop_reason IS NOT NULL AND p_op<>'ready' THEN RAISE EXCEPTION 'Invalid terminal stop'; END IF;
    UPDATE workflow_turn_private.checkpoints SET version=next_version,phase=p_op,ciphertext=p_ciphertext,
      stop_reason=p_stop_reason,resume_authorized=false,paused_at_revision=NULL WHERE plan_id=p_plan;
  ELSE
    RAISE EXCEPTION 'Workflow turn is not resumable' USING ERRCODE='40001';
  END IF;
  RETURN to_jsonb(next_version);
END $$;
REVOKE ALL ON FUNCTION public.workflow_turn_checkpoint(uuid,uuid,text,text,bigint,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.workflow_turn_checkpoint(uuid,uuid,text,text,bigint,text,text,text) TO service_role;

-- A stale process may no longer project a result after another claim took over.
CREATE FUNCTION public.patch_claimed_workflow_plan(p_plan uuid,p_token uuid,p_revision timestamptz,p_patch jsonb)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $$
DECLARE r public.workflow_runs; revision timestamptz;
BEGIN
  r := workflow_turn_private.lock_owner(p_plan,p_token);
  IF jsonb_typeof(p_patch) IS DISTINCT FROM 'object' OR p_patch='{}'::jsonb OR
    p_patch - ARRAY['status','steps','started_at','completed_at','steps_completed','progress_percentage','active_sandbox_id','stop_reason'] <> '{}'::jsonb
    OR (p_patch ? 'stop_reason' AND (p_patch->>'status' IS DISTINCT FROM 'paused' OR coalesce(p_patch->>'stop_reason','') NOT IN
        ('credit_exhausted','plan_context_overflow','no_progress','provider_rejected','reconciliation_required')))
    OR (p_patch ? 'active_sandbox_id' AND (jsonb_typeof(p_patch->'active_sandbox_id')<>'string' OR length(p_patch->>'active_sandbox_id') NOT BETWEEN 1 AND 255))
    OR (p_patch ? 'status' AND coalesce(p_patch->>'status','') NOT IN ('in_progress','completed','failed','paused'))
    OR (p_patch ? 'steps' AND jsonb_typeof(p_patch->'steps') <> 'array') THEN RAISE EXCEPTION 'Invalid workflow projection'; END IF;
  UPDATE public.instance_plans p SET status=coalesce(p_patch->>'status',p.status), steps=coalesce(p_patch->'steps',p.steps),
    metadata=p.metadata || CASE WHEN p_patch ? 'stop_reason' THEN jsonb_build_object('workflow_stop_reason',p_patch->>'stop_reason') ELSE '{}'::jsonb END ||
      CASE WHEN p_patch ? 'active_sandbox_id' THEN jsonb_build_object('active_sandbox_id',p_patch->>'active_sandbox_id') ELSE '{}'::jsonb END,
    started_at=coalesce((p_patch->>'started_at')::timestamptz,p.started_at),
    completed_at=CASE WHEN p_patch ? 'completed_at' THEN (p_patch->>'completed_at')::timestamptz ELSE p.completed_at END,
    steps_completed=coalesce((p_patch->>'steps_completed')::int,p.steps_completed),
    progress_percentage=coalesce((p_patch->>'progress_percentage')::int,p.progress_percentage),
    updated_at=greatest(clock_timestamp(),p.updated_at + interval '1 microsecond')
    WHERE p.id=p_plan AND p.updated_at=p_revision AND p.status IN ('pending','in_progress') RETURNING p.updated_at INTO revision;
  IF NOT FOUND THEN RAISE EXCEPTION 'Workflow plan revision changed' USING ERRCODE='40001'; END IF;
  IF p_patch->>'stop_reason' IN ('credit_exhausted','plan_context_overflow','provider_rejected') THEN
    UPDATE workflow_turn_private.checkpoints SET paused_at_revision=revision,resume_authorized=false
      WHERE plan_id=p_plan AND phase='ready' AND run_id=r.id AND stop_reason=p_patch->>'stop_reason';
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing resumable workflow turn'; END IF;
  END IF;
  RETURN revision;
END $$;
REVOKE ALL ON FUNCTION public.patch_claimed_workflow_plan(uuid,uuid,timestamptz,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.patch_claimed_workflow_plan(uuid,uuid,timestamptz,jsonb) TO service_role;

-- Called only from an authorized explicit resume, never by an automated pickup.
-- A private witness, not just the user-visible reason, authorizes this change.
CREATE FUNCTION public.prepare_explicit_workflow_resume(p_plan uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $$
DECLARE r public.workflow_runs; p public.instance_plans;
BEGIN
  SELECT * INTO STRICT r FROM public.workflow_runs WHERE run_plan_id=p_plan FOR UPDATE;
  SELECT * INTO STRICT p FROM public.instance_plans WHERE id=p_plan FOR UPDATE;
  IF r.user_id IS NULL OR (r.site_id,r.instance_id,r.user_id,r.template_plan_id) IS DISTINCT FROM
      (p.site_id,p.instance_id,p.user_id,p.parent_plan_id) OR p.metadata->'workflow_run' IS DISTINCT FROM 'true'::jsonb
      OR coalesce(p.metadata->'pre_response_only','false'::jsonb)<>'false'::jsonb THEN RETURN false; END IF;
  IF p.status IN ('pending','in_progress') THEN RETURN true; END IF;
  IF p.status<>'paused' OR NOT ((r.status='pending' AND r.claim_token IS NULL) OR
      (r.status='in_progress' AND r.claim_expires_at IS NOT NULL AND r.claim_expires_at<=clock_timestamp())) OR NOT EXISTS (
    SELECT FROM workflow_turn_private.checkpoints c WHERE c.plan_id=p_plan AND c.run_id=r.id AND c.phase='ready'
      AND (c.site_id,c.instance_id,c.user_id)=(r.site_id,r.instance_id,r.user_id) AND c.paused_at_revision=p.updated_at
      AND c.stop_reason IS NOT NULL AND c.stop_reason=p.metadata->>'workflow_stop_reason'
  ) THEN RETURN false; END IF;
  UPDATE public.instance_plans SET status='in_progress',metadata=metadata-'workflow_stop_reason',
    updated_at=greatest(clock_timestamp(),updated_at+interval '1 microsecond') WHERE id=p_plan;
  -- The public pause may have committed immediately before the original
  -- worker died. An expired owner must not renew or settle after explicit resume.
  UPDATE public.workflow_runs SET status='pending',claim_token=NULL,claimed_at=NULL,claim_expires_at=NULL,
    updated_at=clock_timestamp() WHERE id=r.id AND status='in_progress';
  UPDATE workflow_turn_private.checkpoints SET paused_at_revision=NULL,resume_authorized=true WHERE plan_id=p_plan;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.prepare_explicit_workflow_resume(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prepare_explicit_workflow_resume(uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;