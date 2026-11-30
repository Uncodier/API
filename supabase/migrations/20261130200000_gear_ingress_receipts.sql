-- Service-owned dispatch authority. No FK cascade: removing an action must not
-- remove evidence that its workflow may already have started.
BEGIN;
CREATE TABLE public.gear_ingress_receipts (
  action_id uuid PRIMARY KEY,
  binding text NOT NULL,
  phase text NOT NULL CHECK (phase IN ('preparing', 'dispatching', 'completed')),
  owner uuid,
  site_id uuid,
  instance_id uuid,
  admitted boolean NOT NULL DEFAULT false,
  media_started boolean NOT NULL DEFAULT false,
  prepared_media jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.gear_ingress_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gear_ingress_receipts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.gear_ingress_receipts TO service_role;

-- Commit the exact log and its receipt together. Never adopt an incumbent
-- from before this protocol (or a conflicting untrusted log).
CREATE FUNCTION public.admit_gear_ingress_action(p_id uuid, p_owner uuid,
  p_instance uuid, p_site uuid, p_user uuid, p_message text, p_details jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE r public.gear_ingress_receipts%ROWTYPE; saved uuid;
BEGIN
  SELECT * INTO STRICT r FROM public.gear_ingress_receipts WHERE action_id = p_id
    AND owner = p_owner AND phase = 'preparing' AND site_id = p_site FOR UPDATE;
  IF r.admitted THEN
    IF r.instance_id IS DISTINCT FROM p_instance OR NOT EXISTS (
      SELECT 1 FROM public.instance_logs WHERE id = p_id AND instance_id = p_instance
        AND site_id = p_site AND user_id = p_user AND trusted_user_action AND log_type = 'user_action'
        AND details->>'status' = 'running' AND NOT (details ? 'assistant_recovery')
    ) THEN RAISE EXCEPTION 'Gear action scope changed'; END IF;
  ELSE
    INSERT INTO public.instance_logs(id, instance_id, site_id, user_id, level, log_type, trusted_user_action, message, details)
      VALUES(p_id, p_instance, p_site, p_user, 'info', 'user_action', true, p_message,
        p_details || '{"prompt_source":"assistant_route"}'::jsonb) RETURNING id INTO STRICT saved;
    IF saved IS DISTINCT FROM p_id THEN RAISE EXCEPTION 'Gear action id changed'; END IF;
    UPDATE public.gear_ingress_receipts SET instance_id = p_instance, admitted = true WHERE action_id = p_id;
  END IF;
  RETURN p_id;
END $$;
REVOKE ALL ON FUNCTION public.admit_gear_ingress_action(uuid,uuid,uuid,uuid,uuid,text,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admit_gear_ingress_action(uuid,uuid,uuid,uuid,uuid,text,jsonb) TO service_role;
COMMIT;
