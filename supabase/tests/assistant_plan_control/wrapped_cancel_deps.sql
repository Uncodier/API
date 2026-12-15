-- Isolated PG fixture. Use the actual serialized private implementation and the
-- two real wrapper migrations, not an unwrapped UI RPC. Model their external ACL readers.
CREATE SCHEMA location_acl_private; CREATE SCHEMA instance_acl;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT fixture.id(1) $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT current_setting('role') $$;
CREATE FUNCTION public.current_user_site_role(uuid) RETURNS text LANGUAGE sql AS $$ SELECT coalesce(nullif(current_setting('fixture.site_role',true),''),'owner') $$;
CREATE FUNCTION public.user_can(uuid,text) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
CREATE FUNCTION public.location_acl_assert_unscoped_rpc() RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF current_setting('fixture.deny',true)='location' THEN RAISE insufficient_privilege; END IF; END $$;
CREATE FUNCTION instance_acl.assert_original_parent(uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF current_setting('fixture.deny',true)='parent' THEN RAISE insufficient_privilege; END IF; END $$;
ALTER TABLE public.requirements ADD site_id uuid, ADD cron_lock_active boolean, ADD cron_lock_run_id uuid, ADD cron_lock_expires_at timestamptz;
ALTER TABLE public.requirement_status ADD id uuid, ADD updated_at timestamptz, ADD stage text, ADD active_sandbox_id text;
CREATE TABLE public.requirement_migration_diagnostics(requirement_id uuid,state text);
CREATE TABLE public.harness_sessions(id uuid,snapshot jsonb,lease_owner text,lease_expires_at timestamptz);
CREATE TABLE public.harness_requirement_runs(requirement_id uuid,session_id uuid);
\set callee `sed -n '/^CREATE FUNCTION location_acl_private.original_4379393(/,/^\$\$;/p' ../makinari-db-scheme/bootstrap/supabase/migrations/20261027000006_qa_baseline_006.sql`
:callee
\set wrapper `sed -n '/^CREATE FUNCTION public.cancel_quiescent_instance_plan(/,/END\$_\$;/p' ../makinari-db-scheme/bootstrap/supabase/migrations/20261027000020_qa_baseline_020.sql`
:wrapper
\set harden `sed -n '/^DO \$\$ DECLARE f record; target_oid/,/^END \$\$;/p' ../makinari-db-scheme/supabase/migrations/20261130210000_instance_member_access.sql`
:harden
REVOKE ALL ON FUNCTION location_acl_private.original_4379393(uuid,uuid),public.cancel_quiescent_instance_plan(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.cancel_quiescent_instance_plan(uuid,uuid) TO authenticated;
CREATE TEMP TABLE cancel_wrapper_before AS SELECT p.* FROM pg_proc p WHERE p.oid='public.cancel_quiescent_instance_plan(uuid,uuid)'::regprocedure;