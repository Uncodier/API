-- Deploy before the new Ask readers. NULL preserves the historical default.
BEGIN;
ALTER TABLE public.remote_instances ADD COLUMN reasoning_effort text
  CHECK (reasoning_effort IN ('low','medium','high'));
ALTER TABLE public.instance_pending_work ADD COLUMN reasoning_effort text
  CHECK (reasoning_effort IN ('low','medium','high'));

-- Existing RLS still governs all reads and writes. A shared instance is not
-- permission to change the owner's preference or the cost of a queued action.
CREATE FUNCTION public.guard_ask_reasoning_effort() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE access_scope jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.reasoning_effort IS NOT DISTINCT FROM NEW.reasoning_effort THEN RETURN NEW; END IF;
    IF TG_TABLE_NAME = 'instance_pending_work' THEN
      RAISE EXCEPTION 'queued_effort_immutable' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.reasoning_effort IS NULL THEN RETURN NEW;
  END IF;
  IF current_user IN ('service_role','postgres','supabase_admin') THEN RETURN NEW; END IF;
  access_scope := public.read_workspace_screen_scope(NEW.site_id);
  IF auth.uid() IS NULL OR NEW.user_id IS DISTINCT FROM auth.uid()
     OR access_scope->>'actor_id' IS DISTINCT FROM auth.uid()::text
     OR access_scope->>'site_id' IS DISTINCT FROM NEW.site_id::text
     OR access_scope->>'location_restricted' IS DISTINCT FROM 'false'
     OR (access_scope->>'role' IN ('owner','admin') OR NOT (access_scope->'blocked_screens' ? 'aiWorkspace')) IS NOT TRUE
     OR public.user_can(NEW.site_id, 'update') IS NOT TRUE THEN
    RAISE EXCEPTION 'effort_permission_required' USING ERRCODE = '42501';
  END IF;
  IF TG_TABLE_NAME = 'instance_pending_work' THEN
    IF NEW.activity IS DISTINCT FROM 'ask' OR NOT EXISTS (
      SELECT FROM public.remote_instances i WHERE i.id=NEW.instance_id AND i.site_id=NEW.site_id
        AND i.user_id=auth.uid() AND NOT i.is_archived
    ) THEN RAISE EXCEPTION 'effort_owner_required' USING ERRCODE = '42501'; END IF;
  ELSIF TG_OP = 'UPDATE' AND (OLD.user_id IS DISTINCT FROM auth.uid() OR OLD.site_id IS DISTINCT FROM NEW.site_id) THEN
    RAISE EXCEPTION 'effort_owner_required' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_ask_reasoning_effort() FROM PUBLIC;
CREATE TRIGGER guard_ask_instance_effort BEFORE INSERT OR UPDATE OF reasoning_effort ON public.remote_instances
  FOR EACH ROW EXECUTE FUNCTION public.guard_ask_reasoning_effort();
CREATE TRIGGER guard_ask_pending_effort BEFORE INSERT OR UPDATE OF reasoning_effort ON public.instance_pending_work
  FOR EACH ROW EXECUTE FUNCTION public.guard_ask_reasoning_effort();
NOTIFY pgrst, 'reload schema';
COMMIT;