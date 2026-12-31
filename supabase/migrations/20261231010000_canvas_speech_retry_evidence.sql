BEGIN;
SET LOCAL lock_timeout='5s';

-- The private journal is not exposed to the RLS-bound runtime. Return only
-- negative evidence: a claim always fences retries, even without a debit.
CREATE FUNCTION canvas_private.audio_retry_fence(s uuid, a uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT CASE WHEN EXISTS (
    SELECT FROM public.credit_transactions c WHERE c.site_id=d.site_id
      AND c.transaction_type='audio_transcription' AND c.amount<0
      AND c.metadata->>'operation_id'=d.operation_id::text
  ) THEN 'charged' ELSE 'claimed' END
  FROM canvas_private.live_speech_dispatches d WHERE d.site_id=s AND d.action_id=a;
$$;
REVOKE ALL ON FUNCTION canvas_private.audio_retry_fence(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION canvas_private.audio_retry_fence(uuid,uuid) TO screen_turn_runtime;

-- No caller-supplied prior action, actor, operation ID or target. Use the
-- current admitted action and scan a bounded suffix in the same conversation.
CREATE FUNCTION public.inspect_native_canvas_retry(p_site_id uuid,p_instance_id uuid,p_action_id uuid,p_owner text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET row_security=on SET search_path='' AS $$
DECLARE sc jsonb; prior record; fence text; head boolean:=true;
BEGIN
  sc:=screen_turn_private.native_scope(p_site_id,p_instance_id,p_action_id,p_owner,false);
  IF sc->'assets' IS DISTINCT FROM 'true'::jsonb THEN RAISE insufficient_privilege; END IF;
  FOR prior IN
    SELECT l.id,l.user_id,l.details->>'status' AS status,l.details->'lead_bulk_user_session' AS protected,
      l.details->>'execution_mode' AS mode,l.details->>'prompt_source' AS source,
      coalesce(l.details->>'tool_retry_fingerprint',l.details->>'canvas_retry_fingerprint') AS proof
    FROM public.instance_logs l WHERE l.site_id=p_site_id AND l.instance_id=p_instance_id
      AND l.log_type='user_action' AND l.trusted_user_action IS TRUE
    ORDER BY l.created_at DESC,l.id DESC LIMIT 10
  LOOP
    IF prior.user_id IS DISTINCT FROM auth.uid() OR prior.protected IS DISTINCT FROM 'true'::jsonb
      OR prior.mode IS DISTINCT FROM 'direct' OR prior.source IS DISTINCT FROM 'assistant_route' THEN RETURN NULL; END IF;
    IF head THEN
      IF prior.id IS DISTINCT FROM p_action_id OR prior.status IS DISTINCT FROM 'running' THEN RETURN NULL; END IF;
      head:=false; CONTINUE;
    END IF;
    fence:=canvas_private.audio_retry_fence(p_site_id,prior.id);
    IF fence IS NOT NULL THEN RETURN to_jsonb(fence); END IF;
    IF prior.status='failed' AND prior.proof ~ '^[a-f0-9]{64}$' THEN
      RETURN jsonb_build_object('id',prior.id,'fingerprint',prior.proof);
    END IF;
    -- Cross only settled clarification/discovery turns. Do not search past a
    -- cancelled, paused, unprotected, failed, effectful or different-actor turn.
    IF prior.status IS DISTINCT FROM 'completed' OR prior.proof IS NOT NULL OR NOT EXISTS (
      SELECT FROM public.instance_logs t WHERE t.site_id=p_site_id AND t.instance_id=p_instance_id
        AND t.parent_log_id=prior.id AND t.log_type='tool_call'
      HAVING count(*)>0 AND bool_and(coalesce(t.tool_name IN ('skill_lookup','list_canvases','resolve_canvas_by_title',
          'read_screen_context','read_canvas','read_canvas_media_references') OR
          (t.tool_name='tools' AND t.tool_args->>'action' IN ('list','search','describe')),false))
    ) THEN RETURN NULL; END IF;
  END LOOP;
  RETURN NULL;
END $$;
GRANT CREATE ON SCHEMA public TO screen_turn_runtime;
ALTER FUNCTION public.inspect_native_canvas_retry(uuid,uuid,uuid,text) OWNER TO screen_turn_runtime;
REVOKE CREATE ON SCHEMA public FROM screen_turn_runtime;
REVOKE ALL ON FUNCTION public.inspect_native_canvas_retry(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.inspect_native_canvas_retry(uuid,uuid,uuid,text) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;