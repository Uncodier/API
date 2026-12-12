BEGIN;
SET LOCAL lock_timeout = '5s';

-- Service requests have no auth.uid(). Delegate only the canonical, reversible
-- trash operation, as a non-owner subject to the acting user's record RLS.
CREATE ROLE assistant_record_trash_runtime NOLOGIN INHERIT NOSUPERUSER NOBYPASSRLS;
GRANT authenticated TO assistant_record_trash_runtime;
GRANT EXECUTE ON FUNCTION public.site_user_has_effective_access(uuid,uuid) TO assistant_record_trash_runtime;
GRANT assistant_record_trash_runtime TO postgres;
GRANT CREATE ON SCHEMA public TO assistant_record_trash_runtime;

CREATE FUNCTION public.assistant_trash_record(p_site_id uuid, p_actor_id uuid, p_record_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
-- Restore the caller's claims automatically on function exit, including errors.
SET "request.jwt.claim.sub" = '' SET "request.jwt.claim.role" = '' SET "request.jwt.claims" = '{}' AS $$
DECLARE original public.records; receipt jsonb;
BEGIN
  IF p_actor_id IS NULL OR NOT row_security_active('public.records') THEN
    RAISE EXCEPTION 'Record not found or access denied' USING ERRCODE='42501';
  END IF;
  PERFORM set_config('request.jwt.claim.sub', p_actor_id::text, true),
          set_config('request.jwt.claim.role', 'authenticated', true),
          set_config('request.jwt.claims', jsonb_build_object('sub',p_actor_id,'role','authenticated')::text, true);
  IF public.site_user_has_effective_access(p_site_id,p_actor_id) IS DISTINCT FROM true
    OR public.user_can(p_site_id,'delete') IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Record not found or access denied' USING ERRCODE='42501';
  END IF;
  SELECT * INTO original FROM public.records WHERE site_id=p_site_id AND id=p_record_id
    AND deleted_at IS NULL AND source_type IS NULL AND source_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Record not found or access denied' USING ERRCODE='42501'; END IF;
  receipt := public.trash_record(p_record_id);
  IF (receipt->>'id')::uuid IS DISTINCT FROM p_record_id OR (receipt->>'site_id')::uuid IS DISTINCT FROM p_site_id THEN
    RAISE EXCEPTION 'Unconfirmed record trash operation';
  END IF;
  RETURN to_jsonb(original);
END $$;

ALTER FUNCTION public.assistant_trash_record(uuid,uuid,uuid) OWNER TO assistant_record_trash_runtime;
REVOKE CREATE ON SCHEMA public FROM assistant_record_trash_runtime;
REVOKE ALL ON FUNCTION public.assistant_trash_record(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assistant_trash_record(uuid,uuid,uuid) TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;