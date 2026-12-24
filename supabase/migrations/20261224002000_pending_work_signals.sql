BEGIN;
SET LOCAL lock_timeout = '5s';

-- Do not clear existing or ambiguous claims to install the index. Duplicate
-- outstanding claims require reconciliation before this migration can run.
LOCK TABLE public.instance_pending_work IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.instance_pending_work WHERE status='claimed'
             GROUP BY instance_id HAVING count(*)>1) THEN
    RAISE EXCEPTION 'Multiple pending claims: reconcile with the original actions before installing the queue index'
      USING ERRCODE='23505';
  END IF;
END $$;
CREATE UNIQUE INDEX instance_pending_single_claim ON public.instance_pending_work(instance_id)
  WHERE status='claimed';

-- The event and the retained sweep lock the same parent. Never SKIP LOCKED
-- on the queue itself: a locked oldest item must not promote its successor.
CREATE FUNCTION public.claim_ready_pending_work(p_site uuid,p_instance uuid,p_limit integer)
RETURNS SETOF public.instance_pending_work LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog SET lock_timeout='1s' AS $$
DECLARE candidate record; head public.instance_pending_work; claimed public.instance_pending_work;
BEGIN
  IF (p_site IS NULL) <> (p_instance IS NULL) OR current_setting('transaction_isolation')<>'read committed'
    THEN RAISE invalid_parameter_value; END IF;
  FOR candidate IN
    SELECT i.id,i.site_id FROM public.remote_instances i
    CROSS JOIN LATERAL (SELECT w.created_at,w.id,w.actor_verified,w.site_id,w.user_id FROM public.instance_pending_work w
      WHERE w.instance_id=i.id AND w.status='pending' ORDER BY w.created_at,w.id LIMIT 1) q
    WHERE (p_instance IS NULL OR (i.id,i.site_id)=(p_instance,p_site)) AND i.is_archived IS FALSE
      -- An unverified FIFO head blocks only its instance, never a whole page
      -- of ready work. Do not skip it to promote another row of that instance.
      AND q.actor_verified IS TRUE AND q.site_id=i.site_id AND q.user_id IS NOT NULL
      AND NOT EXISTS (SELECT FROM public.instance_pending_work w WHERE w.instance_id=i.id AND w.status='claimed')
      AND NOT EXISTS (SELECT FROM public.instance_logs l WHERE l.instance_id=i.id AND l.log_type='user_action'
                         AND l.details->>'status'='running')
    ORDER BY q.created_at,q.id LIMIT least(greatest(p_limit,1),500) FOR UPDATE OF i SKIP LOCKED
  LOOP
    BEGIN
      SELECT * INTO head FROM public.instance_pending_work w
        WHERE w.instance_id=candidate.id AND w.status='pending'
        ORDER BY w.created_at,w.id LIMIT 1 FOR UPDATE NOWAIT;
      IF NOT FOUND OR head.actor_verified IS NOT TRUE OR head.user_id IS NULL OR head.site_id IS DISTINCT FROM candidate.site_id
         OR EXISTS (SELECT FROM public.instance_pending_work w WHERE w.instance_id=candidate.id AND w.status='claimed')
         OR EXISTS (SELECT FROM public.instance_logs l WHERE l.instance_id=candidate.id AND l.log_type='user_action'
                       AND l.details->>'status'='running') THEN CONTINUE; END IF;
      UPDATE public.instance_pending_work SET status='claimed',claimed_at=clock_timestamp()
        WHERE id=head.id AND status='pending' RETURNING * INTO claimed;
      IF FOUND THEN RETURN NEXT claimed; END IF;
    EXCEPTION WHEN lock_not_available OR unique_violation THEN CONTINUE;
    END;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.load_ready_pending_work(p_limit integer DEFAULT 200)
RETURNS SETOF public.instance_pending_work LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT * FROM public.claim_ready_pending_work(NULL,NULL,p_limit)
$$;
REVOKE ALL ON FUNCTION public.claim_ready_pending_work(uuid,uuid,integer), public.load_ready_pending_work(integer)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ready_pending_work(uuid,uuid,integer), public.load_ready_pending_work(integer) TO service_role;

-- Producer remains OFF. Only disposable SQL rehearsals insert a row. The
-- receiving API has an independent test-only gate. No message, actor grant,
-- prompt or log row is forwarded to the workflow webhook or its subscribers.
CREATE SCHEMA IF NOT EXISTS assistant_queue_private;
REVOKE ALL ON SCHEMA assistant_queue_private FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE assistant_queue_private.rehearsal(enabled boolean PRIMARY KEY CHECK (enabled));
REVOKE ALL ON assistant_queue_private.rehearsal FROM PUBLIC, anon, authenticated, service_role;
CREATE FUNCTION assistant_queue_private.signal_pending_work() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE endpoint text; credential text;
BEGIN
  IF NOT EXISTS (SELECT FROM assistant_queue_private.rehearsal WHERE enabled) OR
     NOT EXISTS (SELECT FROM public.instance_pending_work w WHERE w.instance_id=NEW.instance_id AND w.site_id=NEW.site_id
      AND w.status='pending' AND w.actor_verified) THEN RETURN NULL; END IF;
  SELECT decrypted_secret INTO STRICT endpoint FROM vault.decrypted_secrets WHERE name='workflow_webhook_url';
  SELECT decrypted_secret INTO STRICT credential FROM vault.decrypted_secrets WHERE name='workflow_webhook_api_key';
  IF endpoint !~ '^https://[^/@?#]+/api/workflow/webhook/?$' OR coalesce(btrim(credential),'')='' THEN RETURN NULL; END IF;
  PERFORM net.http_post(url:=endpoint,params:='{}'::jsonb,timeout_milliseconds:=5000,
    headers:=jsonb_build_object('Content-Type','application/json','x-api-key',credential),
    body:=jsonb_build_object('table','assistant_pending_signal','type','INSERT','schema','public',
      'event_id',gen_random_uuid(),'record',jsonb_build_object('site_id',NEW.site_id,'instance_id',NEW.instance_id)));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Never abort the durable enqueue/settlement or log Vault or net details.
  RAISE WARNING 'Pending signal unavailable (%). Sweep retained.',SQLSTATE;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION assistant_queue_private.signal_pending_work() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER assistant_pending_enqueued AFTER INSERT ON public.instance_pending_work
  FOR EACH ROW WHEN (NEW.actor_verified AND NEW.status='pending') EXECUTE FUNCTION assistant_queue_private.signal_pending_work();
CREATE TRIGGER assistant_claim_finished AFTER UPDATE OF status ON public.instance_pending_work
  FOR EACH ROW WHEN (OLD.status='claimed' AND NEW.status IN ('sent','cancelled')) EXECUTE FUNCTION assistant_queue_private.signal_pending_work();
CREATE TRIGGER assistant_instance_released AFTER UPDATE OF details ON public.instance_logs FOR EACH ROW
  WHEN (NEW.log_type='user_action' AND NEW.trusted_user_action AND OLD.details->>'status'='running'
    AND NEW.details->>'status' IN ('completed','cancelled','failed','stopped','paused'))
  EXECUTE FUNCTION assistant_queue_private.signal_pending_work();
COMMIT;