BEGIN;
SET LOCAL lock_timeout = '5s';

-- This creates no work and changes no existing claims. Only a service worker
-- may exchange a live run id. The offered id carries the exact snapshot CAS.
CREATE FUNCTION public.transfer_requirement_checkpoint(
  p_requirement_id uuid,p_run_id text,p_generation integer,p_session_id uuid,
  p_site_id uuid,p_user_id uuid,p_instance_id uuid,p_mode text,p_version bigint,p_capacity integer
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r public.requirements%ROWTYPE; s public.harness_sessions%ROWTYPE;
  next_id text; decision text; busy integer;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('start','offer','consume') OR p_capacity IS NULL OR p_capacity NOT BETWEEN 1 AND 100
    OR (p_mode='start' AND (p_version IS NOT NULL OR p_run_id NOT LIKE 'agent-cron-%'))
    OR (p_mode<>'start' AND (p_version IS NULL OR p_version<1))
    OR (p_mode='offer' AND (p_run_id !~ '^agent-work-[0-9]+-[0-9a-f-]{36}$'
        OR p_version<=split_part(p_run_id,'-',3)::bigint))
    OR (p_mode='consume' AND p_run_id NOT LIKE 'agent-next-'||p_version::text||'-%') THEN
    RETURN jsonb_build_object('state','denied');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('requirement-cron-global-capacity',0));
  IF public.assert_agent_requirement_run(p_requirement_id,p_run_id,p_generation,p_session_id) IS DISTINCT FROM true THEN
    RETURN jsonb_build_object('state','denied');
  END IF;
  SELECT * INTO STRICT r FROM public.requirements WHERE id=p_requirement_id FOR UPDATE;
  IF r.user_id IS DISTINCT FROM p_user_id OR r.site_id IS DISTINCT FROM p_site_id OR
      r.metadata->>'runner_instance_id' IS DISTINCT FROM p_instance_id::text OR r.status<>'in-progress' OR
      r.metadata ? 'execution_hold' THEN RAISE EXCEPTION 'Invalid continuation scope'; END IF;
  SELECT * INTO s FROM public.harness_sessions WHERE id=p_session_id FOR UPDATE;
  IF (p_mode<>'start' AND (NOT FOUND OR s.version IS DISTINCT FROM p_version
      OR s.snapshot->'version' IS DISTINCT FROM to_jsonb(p_version) OR s.snapshot->>'id' IS DISTINCT FROM p_session_id::text
      OR s.snapshot->>'status' IS DISTINCT FROM 'running'
      OR s.snapshot ? 'pending' OR s.snapshot#>>'{request,requirementId}' IS DISTINCT FROM r.id::text)) OR
      (FOUND AND (s.sandbox_cleanup_token IS NOT NULL OR s.lease_expires_at>clock_timestamp() OR
        (p_mode<>'start' AND s.lease_owner IS NOT NULL))) THEN
    RAISE EXCEPTION 'Checkpoint not available';
  END IF;
  SELECT count(*) INTO busy FROM public.requirements WHERE cron_lock_active AND cron_lock_expires_at>clock_timestamp();
  IF EXISTS(SELECT 1 FROM public.requirement_commands WHERE requirement_id=r.id AND applied_at IS NULL)
    OR NOT EXISTS(SELECT 1 FROM public.sites WHERE id=p_site_id AND archived_at IS NULL)
    -- Match the scheduler's withdrawable balance, including negative wallets.
    OR NOT EXISTS(SELECT 1 FROM public.billing WHERE site_id=p_site_id AND credits_available>=0
      AND credits_available::text NOT IN ('NaN','Infinity','-Infinity')
      AND coalesce(account_balance,0)::text NOT IN ('NaN','Infinity','-Infinity')
      AND credits_available+coalesce(account_balance,0)>0)
    OR EXISTS(SELECT 1 FROM public.harness_model_credit_reservations WHERE requirement_id=r.id AND state IN ('reserved','dispatched','pending'))
    OR busy>p_capacity OR (p_mode='offer' AND busy>=p_capacity AND EXISTS(
      SELECT 1 FROM public.requirements q WHERE q.id<>r.id AND q.status IN ('backlog','in-progress')
        AND NOT coalesce(q.metadata ? 'execution_hold',false) AND coalesce(q.cron_lock_expires_at,'-infinity')<=clock_timestamp()
        AND q.updated_at<r.updated_at)) THEN
    -- Atomically relinquish only this valid claim; an ambiguous RPC response
    -- is never followed by a client-side finish or a second transfer.
    IF NOT public.finish_agent_requirement_cycle(r.id,p_run_id,p_generation,p_session_id,'running','',
      'Checkpoint retained for scheduler admission.') THEN RAISE EXCEPTION 'Admission changed'; END IF;
    RETURN jsonb_build_object('state','yielded');
  END IF;
  decision:=CASE WHEN p_mode='offer' THEN 'offered' ELSE 'acquired' END;
  -- A consumed offer cannot itself serve as evidence of a new completed
  -- window. Bind the worker to its starting version under the same lock.
  next_id:=CASE WHEN p_mode='offer' THEN 'agent-next-'||p_version::text||'-'
    ELSE 'agent-work-'||coalesce(s.version,0)::text||'-' END || gen_random_uuid()::text;
  UPDATE public.requirements SET cron_lock_run_id=next_id,cron_lock_expires_at=clock_timestamp()+interval '300 seconds'
    WHERE id=r.id AND cron_lock_run_id=p_run_id AND cron_lock_active AND cron_lock_expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'Continuation claim expired'; END IF;
  RETURN jsonb_build_object('state',decision,'run_id',next_id);
END;
$$;
REVOKE ALL ON FUNCTION public.transfer_requirement_checkpoint(uuid,text,integer,uuid,uuid,uuid,uuid,text,bigint,integer)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.transfer_requirement_checkpoint(uuid,text,integer,uuid,uuid,uuid,uuid,text,bigint,integer) TO service_role;
COMMIT;
