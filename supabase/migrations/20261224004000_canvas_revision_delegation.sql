-- Optional AA-08 pilot. No backfill. Only the owner may consent, under the
-- existing interactive RLS guard. No JWT impersonation or source access for
-- service_role. The one disclosed fact is that the selected revision is current.
BEGIN;
SET LOCAL lock_timeout = '3s';
CREATE TABLE screen_turn_private.revision_consents (
  site_id uuid NOT NULL, instance_id uuid NOT NULL, actor uuid NOT NULL,
  host text NOT NULL CHECK(host IN ('gear','plan','workflow','requirement')),
  work_id uuid NOT NULL, step_id text NOT NULL CHECK(length(step_id)<=256),
  canvas_id uuid NOT NULL, revision integer NOT NULL CHECK(revision>0),
  expires_at timestamptz NOT NULL, revoked boolean NOT NULL DEFAULT false,
  PRIMARY KEY(site_id,instance_id,actor,host,work_id,step_id),
  FOREIGN KEY (site_id,canvas_id,revision) REFERENCES public.canvas_versions(site_id,canvas_id,version) ON DELETE CASCADE,
  FOREIGN KEY (instance_id) REFERENCES public.remote_instances(id) ON DELETE CASCADE,
  CHECK ((host IN ('plan','workflow')) = (step_id<>''))
);
ALTER TABLE screen_turn_private.revision_consents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON screen_turn_private.revision_consents FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE(revoked) ON screen_turn_private.revision_consents TO screen_turn_runtime;
CREATE POLICY original_actor ON screen_turn_private.revision_consents TO screen_turn_runtime
  USING(actor=auth.uid()) WITH CHECK(actor=auth.uid());

-- work_id: exact trusted Gear action, plan or materialized occurrence, or
-- requirement session (not the reusable requirement id). Never a template.
CREATE FUNCTION public.consent_canvas_revision(p_site uuid,p_instance uuid,p_host text,p_work uuid,p_step text,
  p_canvas uuid,p_revision integer,p_expires timestamptz) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET row_security=on AS $$
DECLARE actor_id uuid:=auth.uid();
BEGIN
  IF current_setting('role',true) IS DISTINCT FROM 'authenticated' OR actor_id IS NULL
    OR auth.jwt()->'is_anonymous' IS DISTINCT FROM 'false'::jsonb OR p_expires IS NULL
    OR p_expires<=clock_timestamp() OR p_expires>clock_timestamp()+interval '1 day'
    OR NOT EXISTS(SELECT FROM public.sites WHERE id=p_site AND user_id=actor_id AND archived_at IS NULL)
    OR NOT EXISTS(SELECT FROM public.remote_instances WHERE (id,site_id,user_id)=(p_instance,p_site,actor_id) AND NOT is_archived)
    OR NOT EXISTS(SELECT FROM public.canvases WHERE (site_id,id,head_version)=(p_site,p_canvas,p_revision) AND archived_at IS NULL)
    THEN RAISE insufficient_privilege; END IF;
  PERFORM screen_turn_private.check_host(p_site,p_instance,NULL,'canvases',p_canvas,p_revision,false,false);
  INSERT INTO screen_turn_private.revision_consents(site_id,instance_id,actor,host,work_id,step_id,canvas_id,revision,expires_at)
    VALUES(p_site,p_instance,actor_id,p_host,p_work,p_step,p_canvas,p_revision,p_expires)
    ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;

-- Revocation does not require a still-visible document or active workspace.
CREATE FUNCTION public.revoke_canvas_revision(p_site uuid,p_instance uuid,p_host text,p_work uuid,p_step text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET row_security=on AS $$
BEGIN
  UPDATE screen_turn_private.revision_consents SET revoked=true
    WHERE (site_id,instance_id,actor,host,work_id,step_id)=(p_site,p_instance,auth.uid(),p_host,p_work,p_step);
  RETURN FOUND;
END $$;
GRANT CREATE ON SCHEMA public TO screen_turn_runtime;
ALTER FUNCTION public.consent_canvas_revision(uuid,uuid,text,uuid,text,uuid,integer,timestamptz) OWNER TO screen_turn_runtime;
ALTER FUNCTION public.revoke_canvas_revision(uuid,uuid,text,uuid,text) OWNER TO screen_turn_runtime;
REVOKE CREATE ON SCHEMA public FROM screen_turn_runtime;
REVOKE ALL ON FUNCTION public.consent_canvas_revision(uuid,uuid,text,uuid,text,uuid,integer,timestamptz),
  public.revoke_canvas_revision(uuid,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.consent_canvas_revision(uuid,uuid,text,uuid,text,uuid,integer,timestamptz),
  public.revoke_canvas_revision(uuid,uuid,text,uuid,text) TO authenticated;

-- Verify current ownership separately from the user's consent. An unrelated
-- plan, old run, new generation, paused session or stale step is not authority.
CREATE FUNCTION public.verify_delegated_canvas_revision(p_site uuid,p_instance uuid,p_actor uuid,p_host text,
  p_work uuid,p_step text,p_owner text,p_generation bigint) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE g screen_turn_private.revision_consents; owned boolean:=false;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' OR nullif(p_owner,'') IS NULL THEN RETURN false; END IF;
  SELECT * INTO g FROM screen_turn_private.revision_consents
    WHERE (site_id,instance_id,actor,host,work_id,step_id)=(p_site,p_instance,p_actor,p_host,p_work,p_step)
      AND NOT revoked AND expires_at>clock_timestamp() FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  CASE p_host
    WHEN 'gear' THEN
      SELECT EXISTS (SELECT FROM public.instance_logs l WHERE (l.id,l.site_id,l.instance_id,l.user_id)=(p_work,p_site,p_instance,p_actor)
        AND l.log_type='user_action' AND l.trusted_user_action AND l.details @> '{"status":"running","gear_independent_turn":true,
          "assistant_recovery":{"version":1,"inFlight":true,"turnDispatched":true,"inFlightKind":"turn",
          "execution":{"agentType":"gear","executionMode":"direct"}}}'
        AND l.details#>>'{assistant_recovery,turnId}'=p_owner
        AND l.details#>>'{assistant_recovery,respawnCount}'=p_generation::text
        AND NOT ((l.details->'assistant_recovery') ?| ARRAY['lease_token','restrictedTurnEvidence','uncertainToolEffect'])
        FOR SHARE) INTO owned;
    WHEN 'workflow' THEN
      SELECT EXISTS (SELECT FROM workflow_turn_private.checkpoints c JOIN public.workflow_runs w ON w.id=c.run_id
        JOIN public.instance_plans p ON p.id=c.plan_id
        WHERE (c.plan_id,c.site_id,c.instance_id,c.user_id,c.step_id)=(p_work,p_site,p_instance,p_actor,p_step)
          AND (p.site_id,p.instance_id,p.user_id,p.parent_plan_id)=(p_site,p_instance,p_actor,w.template_plan_id)
          AND (w.site_id,w.instance_id,w.user_id,w.run_plan_id)=(p_site,p_instance,p_actor,p_work)
          AND p.status='in_progress' AND p.metadata->'workflow_run'='true'::jsonb
          AND coalesce(p.metadata->'dry_run','false')='false'::jsonb
          AND coalesce(p.metadata->'pre_response_only','false')='false'::jsonb
          AND w.claim_token=c.owner_token AND w.claim_expires_at>clock_timestamp() AND w.status='in_progress'
          AND c.phase='running' AND c.version=p_generation AND c.binding=p_owner FOR SHARE) INTO owned;
    WHEN 'requirement' THEN
      SELECT EXISTS (SELECT FROM public.harness_requirement_runs m JOIN public.requirements r ON r.id=m.requirement_id
        JOIN public.harness_sessions s ON s.id=m.session_id
        WHERE (s.id,s.site_id,s.user_id)=(p_work,p_site,p_actor) AND s.snapshot->>'status'='running'
          AND s.snapshot#>>'{request,requirementId}'=r.id::text AND s.lease_owner IS NOT NULL AND s.lease_expires_at>clock_timestamp()
          AND m.site_id=p_site AND m.generation=p_generation AND r.user_id=p_actor AND r.site_id=p_site
          AND r.metadata->>'requirement_execution_generation'=p_generation::text AND r.metadata->>'runner_instance_id'=p_instance::text
          AND NOT (r.metadata ? 'execution_hold') AND r.status='in-progress'
          AND NOT EXISTS(SELECT FROM public.requirement_commands WHERE requirement_id=r.id AND applied_at IS NULL)
          AND r.cron_lock_active AND r.cron_lock_run_id=p_owner AND r.cron_lock_expires_at>clock_timestamp()
          AND public.agent_requirement_runner_allowed(r.id,p_instance) IS TRUE FOR SHARE) INTO owned;
    WHEN 'plan' THEN
      SELECT EXISTS (SELECT FROM public.instance_plans p CROSS JOIN LATERAL jsonb_array_elements(p.steps) x
        WHERE (p.id,p.site_id,p.instance_id,p.user_id)=(p_work,p_site,p_instance,p_actor) AND p.status='in_progress'
          AND NOT (coalesce(p.metadata,'{}') ?| ARRAY['workflow_run','workflow_template','requirement_id'])
          AND x->>'id'=p_step AND x->>'status'='in_progress' AND p_generation=0
          AND CASE WHEN x#>>'{result,assistant_execution,orphan_plan_claim_id}'=p_owner
            THEN public.orphan_plan_claim_active(p_work,p_owner::uuid)
            WHEN x#>>'{result,assistant_execution,plan_control_action_id}'=p_owner
            THEN public.read_assistant_plan_control(p_site,p_instance,p_actor,p_owner::uuid)
              @> jsonb_build_object('outcome','start_requested','plan_id',p_work)
            ELSE false END FOR SHARE OF p) INTO owned;
    ELSE RETURN false;
  END CASE;
  IF owned IS NOT TRUE THEN RETURN false; END IF;
  -- A deliberately narrower grant than ordinary Canvas RLS: original primary
  -- owner only, no location exclusions, explicitly enabled site, no content.
  RETURN public.site_user_has_effective_access(p_site,p_actor) IS TRUE AND NOT EXISTS(
    SELECT FROM public.site_members m JOIN public.site_member_location_restrictions l ON (l.site_id,l.site_member_id)=(m.site_id,m.id)
    WHERE m.user_id=p_actor) AND EXISTS(
    SELECT FROM public.sites s JOIN public.remote_instances i ON i.site_id=s.id JOIN auth.users u ON u.id=s.user_id
      JOIN public.canvas_site_features f ON f.site_id=s.id JOIN public.canvases c ON c.site_id=s.id
    WHERE (s.id,s.user_id,i.id,i.user_id)=(p_site,p_actor,p_instance,p_actor) AND s.archived_at IS NULL AND NOT i.is_archived
      AND i.status NOT IN ('paused','stopped','stopping','cancelled') AND u.is_anonymous IS FALSE AND u.deleted_at IS NULL
      AND (u.banned_until IS NULL OR u.banned_until<=clock_timestamp()) AND f.assistant_enabled AND f.editor_enabled
      AND c.id=g.canvas_id AND c.head_version=g.revision AND c.archived_at IS NULL AND g.expires_at>clock_timestamp() FOR SHARE);
END $$;
REVOKE ALL ON FUNCTION public.verify_delegated_canvas_revision(uuid,uuid,uuid,text,uuid,text,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.verify_delegated_canvas_revision(uuid,uuid,uuid,text,uuid,text,text,bigint) TO service_role;
COMMIT;