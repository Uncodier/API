BEGIN;
SET LOCAL lock_timeout = '5s';

-- Only confirmed, unreserved insufficient deductions are known unpaid liabilities.
-- Other reconciliation states (including uncertain transport) are not proof of debt.
CREATE INDEX openrouter_unpaid_generation_site_idx ON public.openrouter_generation_charges(site_id)
  WHERE state = 'pending' AND result->>'error' = 'Insufficient credits'
    AND NOT (metadata ? 'harness_reservation_event');

CREATE FUNCTION public.check_assistant_inference_credits(p_site_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  available numeric;
  required numeric;
BEGIN
  IF (public.renew_site_plan_credits(p_site_id)->>'success') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'Credit renewal unavailable';
  END IF;
  -- Same snapshot for wallet and liabilities: a concurrent settlement must not
  -- make the debit disappear from both. No reservation for the new call is made.
  SELECT b.credits_available + coalesce(b.account_balance, 0),
    0.001 + (SELECT coalesce(sum(g.amount), 0) FROM public.openrouter_generation_charges g
      WHERE g.site_id = b.site_id AND g.state = 'pending' AND g.result->>'error' = 'Insufficient credits'
        AND NOT (g.metadata ? 'harness_reservation_event'))
    INTO STRICT available, required FROM public.billing b WHERE b.site_id = p_site_id
      AND b.credits_available >= 0 AND b.credits_available::text NOT IN ('NaN','Infinity','-Infinity')
      AND coalesce(b.account_balance, 0)::text NOT IN ('NaN','Infinity','-Infinity');
  RETURN jsonb_build_object('admitted', available >= required, 'available', available, 'required', required);
END;
$$;
REVOKE ALL ON FUNCTION public.check_assistant_inference_credits(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.check_assistant_inference_credits(uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
