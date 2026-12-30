-- Run after 20261230050000_ask_reasoning_effort.sql. Do not backfill old
-- NULLs: their preference at submission is unknown and readers use low.
BEGIN;

CREATE FUNCTION public.snapshot_pending_ask_effort() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  -- Like interactive Ask, an omitted selection inherits only the verified
  -- actor's own preference. Shared instances must not disclose it.
  NEW.reasoning_effort := COALESCE((
    SELECT i.reasoning_effort FROM public.remote_instances i
    WHERE i.id = NEW.instance_id AND i.site_id = NEW.site_id
      AND i.user_id = NEW.user_id AND NOT i.is_archived AND NEW.actor_verified
      AND (current_user IN ('service_role','postgres','supabase_admin') OR NEW.user_id = auth.uid())
  ), 'low');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.snapshot_pending_ask_effort() FROM PUBLIC;

-- BEFORE triggers run alphabetically: connector_pending_work_actor_guard
-- binds the actor and guard_ask_pending_effort authorizes explicit selections
-- first. The latter continues to reject any update of the frozen value.
CREATE TRIGGER snapshot_pending_ask_effort BEFORE INSERT ON public.instance_pending_work
  FOR EACH ROW WHEN (NEW.activity = 'ask' AND NEW.reasoning_effort IS NULL)
  EXECUTE FUNCTION public.snapshot_pending_ask_effort();

COMMIT;