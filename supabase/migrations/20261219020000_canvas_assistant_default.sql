BEGIN;
SET LOCAL lock_timeout='5s';

-- Missing configuration enables only Canvas Ask, never media or the separate
-- Assets assistant. An explicit denial still wins, including on native writes.
CREATE OR REPLACE FUNCTION public.read_canvas_features(p_site_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT CASE WHEN canvas_private.site_visible(p_site_id) THEN
    jsonb_build_object('editor',true,'assistant',coalesce(f.assistant_enabled,true),'media',coalesce(f.media_enabled,false))
    ELSE '{"editor":false,"assistant":false,"media":false}'::jsonb END
  FROM (VALUES (p_site_id)) AS requested(site_id) LEFT JOIN public.canvas_site_features f USING(site_id);
$$;

-- A missing settings row cannot be locked FOR SHARE. Serialize first insertion
-- with the write-side decision without manufacturing new settings on a read.
CREATE FUNCTION screen_turn_private.fence_first_canvas_setting() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('canvas-rollout:'||NEW.site_id::text,24001));
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION screen_turn_private.fence_first_canvas_setting() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER canvas_first_setting BEFORE INSERT OR UPDATE OF site_id ON public.canvas_site_features
  FOR EACH ROW EXECUTE FUNCTION screen_turn_private.fence_first_canvas_setting();

CREATE OR REPLACE FUNCTION screen_turn_private.lock_rollout(s uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('canvas-rollout:'||s::text,24001));
  PERFORM FROM public.canvas_site_features WHERE site_id=s FOR SHARE;
  IF (public.read_canvas_features(s)->'assistant') IS DISTINCT FROM 'true'::jsonb THEN RAISE insufficient_privilege; END IF;
END; $$;
NOTIFY pgrst,'reload schema';
COMMIT;