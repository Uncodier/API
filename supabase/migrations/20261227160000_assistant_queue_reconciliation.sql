BEGIN;
SET LOCAL lock_timeout='3s';

-- Only the admitted server writer can bind an SDK run. Never recover from a
-- browser-supplied run ID, an old timestamp, or assistant prose.
CREATE TABLE assistant_queue_private.runs (
  action_id uuid PRIMARY KEY REFERENCES public.instance_logs(id) ON DELETE CASCADE,
  run_id text NOT NULL UNIQUE CHECK (length(run_id) BETWEEN 1 AND 256),
  kind text NOT NULL CHECK(kind IN ('direct','standby','queue')),
  check_after timestamptz NOT NULL
);
ALTER TABLE assistant_queue_private.runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON assistant_queue_private.runs FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX assistant_queue_run_due ON assistant_queue_private.runs(check_after);

CREATE FUNCTION public.bind_queue_run(p_action uuid,p_run text,p_kind text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  INSERT INTO assistant_queue_private.runs(action_id,run_id,kind,check_after)
    SELECT l.id,p_run,p_kind,clock_timestamp()+CASE WHEN p_kind='standby' THEN interval '15 minutes' ELSE interval '1 minute' END
    FROM public.instance_logs l WHERE l.id=p_action AND l.log_type='user_action' AND l.trusted_user_action
      AND l.details @> '{"prompt_source":"assistant_route","status":"running","execution_mode":"direct"}'
    ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;

-- Repair missed dispatch acknowledgements only when the exact actor, claim
-- generation and server-created action agree. An INSERT alone is not a start.
CREATE FUNCTION public.reconcile_queue_claims() RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE n integer;
BEGIN
  WITH proven AS (
    SELECT w.id,w.claimed_at FROM public.instance_pending_work w JOIN public.instance_logs l
      ON (l.id,l.site_id,l.instance_id,l.user_id)=(w.id,w.site_id,w.instance_id,w.user_id)
    LEFT JOIN assistant_queue_private.runs r ON r.action_id=l.id AND r.kind='queue'
    WHERE w.status='claimed' AND w.actor_verified AND w.claimed_at<now()-interval '1 minute'
      AND l.trusted_user_action AND l.log_type='user_action' AND l.details->>'prompt_source'='assistant_route'
      AND l.details->'queue_claimed_at'=to_jsonb(extract(epoch FROM w.claimed_at))
      AND (r.action_id IS NOT NULL OR (l.details#>>'{assistant_recovery,execution,callerSource}'='background'
        AND l.details#>>'{assistant_recovery,version}'='1' AND l.details#>>'{assistant_recovery,revision}' IS NOT NULL))
    ORDER BY w.claimed_at LIMIT 100 FOR UPDATE OF w SKIP LOCKED
  ) UPDATE public.instance_pending_work w SET status='sent',sent_at=clock_timestamp()
    FROM proven p WHERE w.id=p.id AND w.status='claimed' AND w.claimed_at=p.claimed_at;
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n;
END $$;

-- Normalize the exact claim timestamp on the trusted INSERT. Legacy rows do
-- not gain a dispatch receipt by matching message text or an approximate date.
CREATE FUNCTION assistant_queue_private.bind_claim() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
DECLARE stamp timestamptz;
BEGIN
  IF current_user NOT IN ('service_role','postgres','supabase_admin') THEN RAISE insufficient_privilege; END IF;
  SELECT w.claimed_at INTO stamp FROM public.instance_pending_work w
    WHERE (w.id,w.site_id,w.instance_id,w.user_id)=(NEW.id,NEW.site_id,NEW.instance_id,NEW.user_id)
      AND w.actor_verified AND w.status='claimed' AND w.claimed_at=(NEW.details->>'queue_claimed_at')::timestamptz FOR SHARE;
  IF stamp IS NULL THEN RAISE EXCEPTION 'Queue claim changed'; END IF;
  NEW.details=jsonb_set(NEW.details,'{queue_claimed_at}',to_jsonb(extract(epoch FROM stamp)));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION assistant_queue_private.bind_claim() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER assistant_bind_queue_claim BEFORE INSERT ON public.instance_logs FOR EACH ROW
  WHEN (NEW.log_type='user_action' AND NEW.trusted_user_action AND NEW.details ? 'queue_claimed_at')
  EXECUTE FUNCTION assistant_queue_private.bind_claim();

CREATE FUNCTION public.due_queue_runs() RETURNS TABLE(action_id uuid,run_id text,kind text,instance_id uuid,site_id uuid,user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  DELETE FROM assistant_queue_private.runs r WHERE r.action_id IN (
    SELECT x.action_id FROM assistant_queue_private.runs x JOIN public.instance_logs l ON l.id=x.action_id
    WHERE x.check_after<=now() AND l.details->>'status' IN ('completed','failed','cancelled','paused','stopped')
    AND NOT EXISTS (SELECT FROM public.instance_pending_work w WHERE w.id=x.action_id AND w.status='claimed') LIMIT 500);
  RETURN QUERY WITH picked AS (
    SELECT r.action_id FROM assistant_queue_private.runs r JOIN public.instance_logs l ON l.id=r.action_id
    WHERE r.check_after<=now() AND l.details->>'status'='running'
      AND EXISTS (SELECT FROM public.instance_pending_work w WHERE w.instance_id=l.instance_id AND w.status IN ('pending','claimed') AND w.actor_verified)
    ORDER BY r.check_after LIMIT 8 FOR UPDATE OF r SKIP LOCKED
  ), deferred AS (
    UPDATE assistant_queue_private.runs r SET check_after=now()+interval '5 minutes' FROM picked p
    WHERE r.action_id=p.action_id RETURNING r.*
  ) SELECT d.action_id,d.run_id,d.kind,l.instance_id,l.site_id,l.user_id FROM deferred d JOIN public.instance_logs l ON l.id=d.action_id;
END $$;

-- Serialize with assistant_plan_private.control. A capability alone is safe;
-- a start receipt, binding, active plan or another execution is not.
CREATE FUNCTION public.settle_queue_action(p_site uuid,p_instance uuid,p_actor uuid,p_action uuid,p_revision uuid,
  p_status text,p_pending uuid DEFAULT NULL,p_claimed timestamptz DEFAULT NULL,p_run text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='1s' AS $$
DECLARE i public.remote_instances; l public.instance_logs; snap jsonb;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN RETURN false; END IF;
  SELECT * INTO i FROM public.remote_instances WHERE id=p_instance AND site_id=p_site AND NOT is_archived FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO l FROM public.instance_logs WHERE (site_id,instance_id,user_id,id)=(p_site,p_instance,p_actor,p_action)
    AND trusted_user_action AND log_type='user_action' AND command_id IS NULL AND step_id IS NULL AND parent_log_id IS NULL
    AND details @> '{"status":"running","prompt_source":"assistant_route","execution_mode":"direct"}'
    AND details#>>'{assistant_recovery,revision}'=p_revision::text FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  snap:=l.details->'assistant_recovery';
  IF NOT (snap @> '{"version":1,"inFlight":false,"respawnCount":0,"execution":{"executionMode":"direct"}}')
    OR snap ?| ARRAY['inFlightKind','turnId','lease_token','requestHandoff','stepRetry','settledRecovery','settledTurnPending',
      'waitingPlanId','uncertainToolEffect','restrictedTurnEvidence','retryNotBefore','continuation','interruptionContext'] THEN RETURN false; END IF;
  IF p_status='cancelled' THEN
    IF i.user_id IS DISTINCT FROM p_actor OR p_run IS NOT NULL OR assistant_plan_private.can_control(p_site,p_actor,'start') IS NOT TRUE
      OR assistant_plan_private.action_admitted(p_site,p_instance,p_actor,p_action,false) IS NOT TRUE THEN RETURN false; END IF;
    PERFORM FROM public.instance_pending_work WHERE (id,instance_id,site_id,user_id)=(p_pending,p_instance,p_site,p_actor)
      AND status='claimed' AND actor_verified AND claimed_at=p_claimed FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN false; END IF;
  ELSIF p_status IN ('completed','paused') THEN
    IF NOT EXISTS (SELECT FROM assistant_queue_private.runs r WHERE r.action_id=p_action AND r.run_id=p_run) THEN RETURN false; END IF;
  ELSE RETURN false; END IF;
  PERFORM FROM public.instance_plans q WHERE q.instance_id=p_instance ORDER BY q.id FOR UPDATE NOWAIT;
  IF EXISTS (SELECT FROM assistant_plan_private.receipts r WHERE r.instance_id=p_instance AND r.outcome='start_requested')
    OR EXISTS (SELECT FROM assistant_plan_private.bindings b WHERE b.action_id=p_action AND b.status='in_progress')
    OR EXISTS (SELECT FROM public.instance_plans q WHERE q.instance_id=p_instance AND q.status IN ('active','in_progress'))
    OR assistant_plan_private.busy(i,p_action,p_action,'queue') IS NOT FALSE THEN RETURN false; END IF;
  UPDATE public.instance_logs SET details=details||jsonb_build_object('status',p_status)||
    CASE WHEN p_status='paused' THEN '{"recovery_pause_reason":"execution_interrupted"}'::jsonb ELSE '{}'::jsonb END
    WHERE id=p_action AND details=l.details;
  RETURN FOUND;
EXCEPTION WHEN lock_not_available OR serialization_failure THEN RETURN false;
END $$;

REVOKE ALL ON FUNCTION public.bind_queue_run(uuid,text,text),public.reconcile_queue_claims(),public.due_queue_runs(),
  public.settle_queue_action(uuid,uuid,uuid,uuid,uuid,text,uuid,timestamptz,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.bind_queue_run(uuid,text,text),public.reconcile_queue_claims(),public.due_queue_runs(),
  public.settle_queue_action(uuid,uuid,uuid,uuid,uuid,text,uuid,timestamptz,text) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;