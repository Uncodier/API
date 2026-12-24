BEGIN;
SET LOCAL lock_timeout = '3s';
-- Older workers cannot supply the exact cost. Use the same conservative
-- threshold as historical attempts, never bypass the shortage gate.
CREATE FUNCTION public.claim_insufficient_credit_email(
  p_site_id uuid, p_recipient_hash text, p_owner_id uuid
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT public.claim_insufficient_credit_email($1, $2, $3, 0.1::numeric)
$$;
REVOKE ALL ON FUNCTION public.claim_insufficient_credit_email(uuid,text,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_insufficient_credit_email(uuid,text,uuid) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;