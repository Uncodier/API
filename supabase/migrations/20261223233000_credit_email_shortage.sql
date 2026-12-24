BEGIN;
SET LOCAL lock_timeout = '5s';

-- Preserve old attempts across rollout. Their historical cost was not recorded;
-- suppress until the site can afford basic enrichment again.
ALTER TABLE public.insufficient_credit_email_site_gates
  ADD COLUMN IF NOT EXISTS recovery_threshold numeric DEFAULT 0.1;
ALTER TABLE public.insufficient_credit_email_site_gates ALTER COLUMN recovery_threshold DROP DEFAULT;

CREATE OR REPLACE FUNCTION public.rearm_credit_notice_on_recovery()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE public.insufficient_credit_email_site_gates
    SET recovery_threshold = NULL
    WHERE site_id = NEW.site_id AND recovery_threshold IS NOT NULL
      AND NEW.credits_available + coalesce(NEW.account_balance, 0) >= recovery_threshold;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.rearm_credit_notice_on_recovery() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS rearm_credit_notice ON public.billing;
CREATE TRIGGER rearm_credit_notice AFTER UPDATE OF credits_available, account_balance ON public.billing
  FOR EACH ROW WHEN (NEW.credits_available + coalesce(NEW.account_balance, 0)
                  > OLD.credits_available + coalesce(OLD.account_balance, 0))
  EXECUTE FUNCTION public.rearm_credit_notice_on_recovery();

UPDATE public.insufficient_credit_email_site_gates g SET recovery_threshold = NULL
  FROM public.billing b WHERE b.site_id = g.site_id
    AND b.credits_available + coalesce(b.account_balance, 0) >= g.recovery_threshold;

-- Old clients fail closed instead of bypassing the new gate.
DROP FUNCTION IF EXISTS public.claim_insufficient_credit_email(uuid, text, uuid);
CREATE OR REPLACE FUNCTION public.claim_insufficient_credit_email(
  p_site_id uuid, p_recipient_hash text, p_owner_id uuid, p_required numeric
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_now timestamptz;
  v_last_attempt_at timestamptz;
  v_required numeric;
  v_balance numeric;
  v_attempted_at timestamptz[];
  v_idempotency_key text;
BEGIN
  IF p_site_id IS NULL OR p_recipient_hash IS NULL OR p_owner_id IS NULL
    OR p_required IS NULL OR p_required <= 0 OR p_required >= 'Infinity'::numeric
    OR length(p_recipient_hash) <> 64
    OR p_recipient_hash COLLATE "C" !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('acquired', false, 'reason', 'invalid_input');
  END IF;

  -- Fixed, disjoint two-int advisory-lock namespaces avoid site/recipient lock
  -- inversion even if hashtext collides. Collisions only over-serialize callers.
  -- Every worker takes the site lock FIRST, then the recipient lock, including
  -- first attempts where no durable row exists yet. Locks last to xact commit.
  PERFORM pg_catalog.pg_advisory_xact_lock(1768121701, pg_catalog.hashtext(p_site_id::text));
  PERFORM pg_catalog.pg_advisory_xact_lock(1768121702, pg_catalog.hashtext(p_recipient_hash));

  -- Bind the owner captured by the caller before resolving its recipient email.
  -- A transfer between that read and claim must not notify the previous owner.
  -- Keep the active owned site stable through commit (including archival/deletion).
  PERFORM 1 FROM public.sites
    WHERE id = p_site_id AND archived_at IS NULL AND user_id = p_owner_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('acquired', false, 'reason', 'site_unavailable');
  END IF;
  -- Serialize with a concurrent top-up, and suppress stale failures after recovery.
  SELECT credits_available + coalesce(account_balance, 0) INTO v_balance
    FROM public.billing WHERE site_id = p_site_id FOR SHARE;
  IF v_balance IS NULL OR v_balance >= p_required THEN
    RETURN jsonb_build_object('acquired', false, 'reason', 'shortage_unconfirmed');
  END IF;
  -- now()/transaction_timestamp() can predate time spent waiting on another
  -- worker. Evaluate rolling windows using wall-clock time AFTER all locks.
  v_now := pg_catalog.clock_timestamp();

  SELECT last_attempt_at, recovery_threshold INTO v_last_attempt_at, v_required
    FROM public.insufficient_credit_email_site_gates WHERE site_id = p_site_id;
  IF v_required IS NOT NULL OR v_last_attempt_at > v_now - interval '24 hours' THEN
    -- Same-site duplicates do not reveal the prior key or consume any budget,
    -- even when the caller supplies a different valid recipient hash.
    RETURN jsonb_build_object('acquired', false, 'reason', 'site_rate_limited');
  END IF;

  SELECT attempted_at INTO v_attempted_at
    FROM public.insufficient_credit_email_recipient_gates WHERE recipient_hash = p_recipient_hash;
  SELECT coalesce(array_agg(attempt_at ORDER BY attempt_at), ARRAY[]::timestamptz[])
    INTO v_attempted_at FROM unnest(v_attempted_at) AS attempts(attempt_at)
    WHERE attempt_at > v_now - interval '24 hours';
  IF cardinality(v_attempted_at) >= 1 THEN
    -- No inserts, updates or even pruning for a denied claim.
    RETURN jsonb_build_object('acquired', false, 'reason', 'recipient_rate_limited');
  END IF;

  v_idempotency_key := 'insufficient-credit-email:' || pg_catalog.gen_random_uuid()::text;
  INSERT INTO public.insufficient_credit_email_site_gates(site_id, last_attempt_at, idempotency_key, recovery_threshold)
    VALUES (p_site_id, v_now, v_idempotency_key, p_required)
    ON CONFLICT (site_id) DO UPDATE
      SET last_attempt_at = EXCLUDED.last_attempt_at, idempotency_key = EXCLUDED.idempotency_key,
          recovery_threshold = EXCLUDED.recovery_threshold;
  INSERT INTO public.insufficient_credit_email_recipient_gates(recipient_hash, attempted_at)
    VALUES (p_recipient_hash, array_append(v_attempted_at, v_now))
    ON CONFLICT (recipient_hash) DO UPDATE SET attempted_at = EXCLUDED.attempted_at;

  RETURN jsonb_build_object('acquired', true, 'idempotency_key', v_idempotency_key);
END;
$$;

REVOKE ALL ON FUNCTION public.claim_insufficient_credit_email(uuid, text, uuid, numeric)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_insufficient_credit_email(uuid, text, uuid, numeric) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
