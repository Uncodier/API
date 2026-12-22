-- From the API root, with PostgreSQL 17 binaries on PATH (including contrib dblink):
--   export LC_ALL=C; d=$(mktemp -d /tmp/robot-plan.XXXXXX); mkdir "$d/socket"
--   initdb -D "$d/data" -U postgres -A trust --no-locale -E UTF8 >/dev/null
--   pg_ctl -D "$d/data" -o "-c listen_addresses='' -c unix_socket_directories=$d/socket" -l "$d/server.log" -w start
--   createdb -h "$d/socket" -U postgres offline_plan_control
--   psql -X -v ON_ERROR_STOP=1 -h "$d/socket" -U postgres -d offline_plan_control -f supabase/tests/assistant_plan_control/offline.sql
--   pg_ctl -D "$d/data" -m fast -w stop
-- Requires siblings market-fit and makinari-db-scheme for the cancelled-plan trigger and wrapped UI RPC. No project or keys.
\set ON_ERROR_STOP on
DO $$ BEGIN
  IF inet_server_addr() IS NOT NULL OR current_setting('listen_addresses')<>'' OR current_database()<>'offline_plan_control'
    OR to_regclass('public.sites') IS NOT NULL THEN RAISE EXCEPTION 'Fresh local offline_plan_control database required'; END IF;
END $$;
CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
CREATE SCHEMA auth; CREATE SCHEMA connector_result_private; CREATE SCHEMA fixture;
CREATE TABLE auth.users(id uuid PRIMARY KEY,is_anonymous boolean DEFAULT false,deleted_at timestamptz,banned_until timestamptz);
CREATE TABLE sites(id uuid PRIMARY KEY,user_id uuid,archived_at timestamptz);
CREATE TABLE site_members(id uuid PRIMARY KEY,site_id uuid REFERENCES sites,user_id uuid,role text,status text,
  manually_disabled boolean DEFAULT false,seat boolean DEFAULT true,blocked_screens text[] DEFAULT '{}',UNIQUE(site_id,user_id));
CREATE TABLE site_ownership(site_id uuid,user_id uuid,PRIMARY KEY(site_id,user_id));
CREATE TABLE site_member_location_restrictions(site_id uuid,site_member_id uuid REFERENCES site_members);
-- Model only the external license reader; the migration's real locks/role decisions operate on these rows.
CREATE FUNCTION site_member_has_access_seat(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT seat FROM public.site_members WHERE id=$1 $$;
CREATE FUNCTION site_user_has_effective_access(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS(SELECT FROM public.sites s WHERE s.id=$1 AND archived_at IS NULL AND (s.user_id=$2 OR EXISTS(
    SELECT FROM public.site_members m WHERE m.site_id=$1 AND m.user_id=$2 AND m.status='active' AND NOT m.manually_disabled AND m.seat))) $$;
CREATE TABLE remote_instances(id uuid PRIMARY KEY,site_id uuid REFERENCES sites,user_id uuid,status text DEFAULT 'pending',
  is_archived boolean DEFAULT false,metadata jsonb,configuration jsonb,provider_instance_id text,command_id uuid);
CREATE TABLE instance_logs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),instance_id uuid REFERENCES remote_instances,site_id uuid,user_id uuid,
  log_type text DEFAULT 'user_action',trusted_user_action boolean DEFAULT true,details jsonb,message text DEFAULT 'Test turn',agent_id uuid,
  created_at timestamptz DEFAULT clock_timestamp(),tool_args jsonb);
CREATE TABLE instance_plans(id uuid PRIMARY KEY,instance_id uuid REFERENCES remote_instances,site_id uuid,user_id uuid,status text,
  command_id uuid,parent_plan_id uuid REFERENCES instance_plans,steps jsonb,metadata jsonb DEFAULT '{}',started_at timestamptz,completed_at timestamptz,
  completion_reason text,updated_at timestamptz DEFAULT clock_timestamp());
CREATE TABLE workflow_runs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),instance_id uuid REFERENCES remote_instances,
  template_plan_id uuid REFERENCES instance_plans,run_plan_id uuid REFERENCES instance_plans,status text,claim_token uuid,completed_at timestamptz);
CREATE TABLE workflow_triggers(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),instance_id uuid REFERENCES remote_instances,template_plan_id uuid REFERENCES instance_plans,enabled boolean);
CREATE TABLE instance_nodes(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),instance_id uuid REFERENCES remote_instances,status text);
CREATE TABLE assistant_workspaces(instance_id uuid PRIMARY KEY REFERENCES remote_instances,site_id uuid,lease_token uuid,lease_expires_at timestamptz);
CREATE TABLE requirements(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),metadata jsonb);
CREATE TABLE requirement_status(instance_id uuid REFERENCES remote_instances,requirement_id uuid);
CREATE TABLE requirement_harness_decisions(LIKE requirement_status); CREATE TABLE requirement_migration_reconciliations(LIKE requirement_status);
CREATE TABLE requirement_migration_execution_handoffs(LIKE requirement_status); CREATE TABLE catalog_item_requirements(LIKE requirement_status);
CREATE TABLE requirement_cron_cycle_outcomes(runner_instance_id uuid,requirement_id uuid);
CREATE TABLE requirement_user_action_receipts(action_id uuid,requirement_id uuid);
CREATE TABLE procurement_workflow_private_instances(instance_id uuid PRIMARY KEY REFERENCES remote_instances);
CREATE FUNCTION procurement_workflow_instance_is_private(i uuid) RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (SELECT FROM public.procurement_workflow_private_instances WHERE instance_id=i) $$;

-- Execute the REAL checked-in producer guards, tombstone, head and requirement binding discovery.
-- Reads only local versioned files; no connector provider, Supabase config or network.
\ir deps.sql
\ir ../../migrations/20261212023000_assistant_plan_control.sql
\ir ../../migrations/20261214010000_assistant_plan_completed_checkpoint.sql
CREATE FUNCTION fixture.id(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT lpad(to_hex(n),32,'0')::uuid $$;
CREATE FUNCTION fixture.action(n integer,d jsonb DEFAULT '{}',u integer DEFAULT 1,i integer DEFAULT 20) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.instance_logs(id,instance_id,site_id,user_id,created_at,details) VALUES(fixture.id(n),fixture.id(i),fixture.id(10),fixture.id(u),
    clock_timestamp(),'{"status":"running","prompt_source":"assistant_route","execution_mode":"direct","plan_control_session":true,
    "assistant_recovery":{"version":1,"respawnCount":0,"inFlight":true,"inFlightKind":"turn","execution":{"executionMode":"direct",
    "callerSource":"interactive","catalogUserSession":true,"customTools":[],"useSdkTools":false}}}'::jsonb || jsonb_build_object('ask_request_sha256',repeat('a',64)) || d) $$;
CREATE FUNCTION fixture.cmd(n integer,c text,p integer DEFAULT 30,u integer DEFAULT 1,i integer DEFAULT 20) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.control_assistant_instance_plan(fixture.id(10),fixture.id(i),fixture.id(u),fixture.id(n),fixture.id(p),c) $$;
CREATE FUNCTION fixture.read(n integer,u integer DEFAULT 1,i integer DEFAULT 20) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.read_assistant_plan_control(fixture.id(10),fixture.id(i),fixture.id(u),fixture.id(n)) $$;
CREATE FUNCTION fixture.outcome(got jsonb,want text,p integer DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF got IS DISTINCT FROM (CASE WHEN want IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object('outcome',want,'plan_id',fixture.id(p))) END)
 THEN RAISE EXCEPTION 'Expected % / plan %, got %',want,p,got; END IF;
END $$;
CREATE FUNCTION fixture.done(n integer) RETURNS void LANGUAGE sql AS $$
  UPDATE public.instance_logs SET details=jsonb_set(details,'{status}','"completed"') WHERE id=fixture.id(n) $$;
-- Legacy execute_step stored completion/output without replacing the exhausted checkpoint.
CREATE FUNCTION fixture.steps() RETURNS jsonb LANGUAGE sql AS $$ SELECT '[{"id":"done","status":"completed","actual_output":"Recorded answer","completed_at":null,
  "result":{"receipt":17,"assistant_execution":{"version":1,"state":"exhausted","awaitingInput":true,"messages":[{"role":"assistant","content":"Which region?"}]}}},
  {"id":"next","status":"pending"},{"id":"three","status":"pending"},{"id":"four","status":"pending"},{"id":"five","status":"pending"}]'::jsonb $$;
-- Deliberately broad ordinary table CRUD here: permission must come from the RPC and provenance guards, not the fixture.
GRANT USAGE ON SCHEMA fixture TO anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.instance_logs,public.instance_plans TO authenticated,service_role;
INSERT INTO auth.users(id) SELECT fixture.id(n) FROM generate_series(1,5) n;
INSERT INTO sites VALUES(fixture.id(10),fixture.id(1),NULL),(fixture.id(11),fixture.id(5),NULL);
INSERT INTO remote_instances(id,site_id,user_id) VALUES (fixture.id(20),fixture.id(10),fixture.id(1)),(fixture.id(21),fixture.id(10),fixture.id(2));
INSERT INTO site_members(id,site_id,user_id,role,status) VALUES(fixture.id(8),fixture.id(10),fixture.id(2),'collaborator','active');
INSERT INTO instance_plans(id,site_id,instance_id,user_id,status,steps) VALUES
  (fixture.id(30),fixture.id(10),fixture.id(20),fixture.id(1),'in_progress',fixture.steps()),
  (fixture.id(31),fixture.id(10),fixture.id(20),fixture.id(1),'pending',fixture.steps()),
  (fixture.id(32),fixture.id(10),fixture.id(21),fixture.id(2),'pending',fixture.steps());
\ir lifecycle.sql
\ir boundaries.sql
\ir concurrency.sql
\ir orphan_plans.sql
\ir ../../migrations/20261214030000_orphan_plan_interruption.sql
\ir orphan_interruption.sql
\ir orphan_turn_checkpoint.sql

\ir ../../migrations/20261215013000_orphan_plan_completion_receipt.sql
\ir orphan_completion_receipt.sql
\ir wrapped_cancel_deps.sql
\ir ../../migrations/20261215210000_cancel_retired_orphan_plan.sql
\ir ../../migrations/20261218010200_cancel_assistant_plan_execution.sql
\ir cancel_retired_orphan.sql
\ir cancel_execution.sql
RESET ROLE;
\ir ../../migrations/20261220020000_orphan_read_handoff.sql
\set test_read_handoff on
\ir orphan_turn_checkpoint.sql
\ir ../../migrations/20261222030000_cancel_retired_manual_ask.sql
\ir cancel_retired_manual.sql
\ir cancel_retired_orphan.sql
