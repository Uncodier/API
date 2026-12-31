-- Extend the existing per-instance preference and immutable queued snapshot.
-- Do not rewrite any previously admitted actions or their RLS/ownership guards.
BEGIN;
SET LOCAL lock_timeout='5s';

ALTER TABLE public.remote_instances
  DROP CONSTRAINT remote_instances_reasoning_effort_check,
  ADD CONSTRAINT remote_instances_reasoning_effort_check CHECK (reasoning_effort IN (
    'low','medium','high','xhigh','max',
    'astra-low','astra-medium','astra-high','astra-xhigh','astra-max'
  ));

ALTER TABLE public.instance_pending_work
  DROP CONSTRAINT instance_pending_work_reasoning_effort_check,
  ADD CONSTRAINT instance_pending_work_reasoning_effort_check CHECK (reasoning_effort IN (
    'low','medium','high','xhigh','max',
    'astra-low','astra-medium','astra-high','astra-xhigh','astra-max'
  ));

CREATE OR REPLACE FUNCTION public.snapshot_pending_ask_effort() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  -- Like interactive Ask, an omitted selection inherits only the verified
  -- actor's own preference. Shared instances must not disclose it.
  NEW.reasoning_effort := COALESCE((
    SELECT i.reasoning_effort FROM public.remote_instances i
    WHERE i.id = NEW.instance_id AND i.site_id = NEW.site_id
      AND i.user_id = NEW.user_id AND NOT i.is_archived AND NEW.actor_verified
      AND (current_user IN ('service_role','postgres','supabase_admin') OR NEW.user_id = auth.uid())
  ), 'medium');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.snapshot_pending_ask_effort() FROM PUBLIC;

COMMIT;
