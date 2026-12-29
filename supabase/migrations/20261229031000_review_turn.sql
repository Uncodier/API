BEGIN;
SET LOCAL lock_timeout='5s';
-- The assistant interprets intent. Only the immediately following trusted turn
-- can apply a reviewed mutation. Never parse, store or compare reply wording.
CREATE SCHEMA IF NOT EXISTS assistant_review_private;
REVOKE ALL ON SCHEMA assistant_review_private FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION assistant_review_private.next_turn(s uuid,u uuid,i uuid,previous uuid,current_action uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT EXISTS (
    SELECT FROM public.instance_logs a JOIN public.instance_logs b
      ON (a.instance_id,a.site_id,a.user_id)=(b.instance_id,b.site_id,b.user_id)
    WHERE (a.id,a.site_id,a.user_id,a.instance_id)=(previous,s,u,i) AND b.id=current_action
      AND a.log_type='user_action' AND b.log_type='user_action'
      AND a.trusted_user_action IS TRUE AND b.trusted_user_action IS TRUE
      AND a.created_at<b.created_at AND length(trim(b.message))>0
      AND NOT EXISTS (SELECT FROM public.instance_logs m WHERE m.instance_id=i AND m.user_id=u AND m.site_id=s
        AND m.log_type='user_action' AND m.trusted_user_action IS TRUE
        AND m.created_at>=a.created_at AND m.id NOT IN (previous,current_action))
  );
$$;
REVOKE ALL ON FUNCTION assistant_review_private.next_turn(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
