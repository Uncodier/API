BEGIN;
SET LOCAL lock_timeout = '5s';

-- The caller supplies only a target. The verified request, not a worker or a
-- model argument, supplies the actor. No JWT settings are written or persisted.
CREATE ROLE assistant_record_trash_runtime NOLOGIN INHERIT NOSUPERUSER NOBYPASSRLS;
GRANT authenticated TO assistant_record_trash_runtime;
GRANT EXECUTE ON FUNCTION public.site_user_has_effective_access(uuid,uuid) TO assistant_record_trash_runtime;
GRANT assistant_record_trash_runtime TO postgres;
GRANT CREATE ON SCHEMA public TO assistant_record_trash_runtime;

CREATE FUNCTION public.assistant_trash_record(p_site_id uuid, p_record_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor uuid := auth.uid(); original public.records; receipt jsonb;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'authenticated' OR actor IS NULL
     OR auth.jwt()->'is_anonymous' IS DISTINCT FROM 'false'::jsonb
     OR NOT row_security_active('public.records') THEN
    RAISE EXCEPTION 'Record not found or access denied' USING ERRCODE='42501';
  END IF;
  IF public.site_user_has_effective_access(p_site_id,actor) IS DISTINCT FROM true
     OR public.user_can(p_site_id,'delete') IS DISTINCT FROM true
     OR NOT (EXISTS (SELECT FROM public.sites WHERE id=p_site_id AND user_id=actor AND archived_at IS NULL)
          OR EXISTS (SELECT FROM public.site_ownership WHERE site_id=p_site_id AND user_id=actor)) THEN
    RAISE EXCEPTION 'Record not found or access denied' USING ERRCODE='42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('records-trash:' || p_site_id::text,0));
  SELECT * INTO original FROM public.records WHERE site_id=p_site_id AND id=p_record_id
    AND deleted_at IS NULL AND source_type IS NULL AND source_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Record not found or access denied' USING ERRCODE='42501'; END IF;
  receipt := public.trash_record(p_record_id);
  IF (receipt->>'id')::uuid IS DISTINCT FROM p_record_id OR (receipt->>'site_id')::uuid IS DISTINCT FROM p_site_id
     OR receipt->>'deletion_batch_id' IS NULL OR (receipt->>'affected_records')::integer IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Unconfirmed record trash operation';
  END IF;
  RETURN jsonb_build_object('record', to_jsonb(original), 'deletion_batch_id', (receipt->>'deletion_batch_id')::uuid);
END $$;
ALTER FUNCTION public.assistant_trash_record(uuid,uuid) OWNER TO assistant_record_trash_runtime;
REVOKE CREATE ON SCHEMA public FROM assistant_record_trash_runtime;
REVOKE ALL ON FUNCTION public.assistant_trash_record(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assistant_trash_record(uuid,uuid) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
