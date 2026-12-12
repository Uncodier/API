-- Native controls for standalone Robots plans. No historical admissions, step replay, worker launch or JWT impersonation.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE SCHEMA assistant_plan_private;
REVOKE ALL ON SCHEMA assistant_plan_private FROM PUBLIC, anon, authenticated, service_role;

-- Require the keyed Ask producer's database boundary, not merely a JSON spelling. The reservation
-- survives log erasure. The monotonic head survives deletion of a newer action, connector or not.
DO $$
BEGIN
  IF EXISTS (SELECT FROM (VALUES
    ('connector_reserve_ask_submission','connector_result_private.reserve_ask_submission()'::regprocedure,5),
    ('connector_direct_turn_guard','connector_result_private.guard_direct_turn()'::regprocedure,19),
    ('ask_record_head','connector_result_private.advance_record_turn()'::regprocedure,5)
  ) AS required(name,func,kind) WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid='public.instance_logs'::regclass AND t.tgname=required.name AND t.tgfoid=required.func
      AND t.tgtype=required.kind AND t.tgenabled IN ('O','A'))) THEN
    RAISE EXCEPTION 'Install the protected Ask admission, update guard and monotonic turn head first';
  END IF;
END $$;

-- Bind route admission on INSERT only. A delayed server checkpoint must not grant authority
-- to an older action; browser lifecycle writes may stop a keyed action, never re-admit it.
CREATE FUNCTION assistant_plan_private.freeze_admission() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$ BEGIN RAISE insufficient_privilege; END $$;
CREATE TRIGGER assistant_plan_freeze_admission BEFORE UPDATE ON public.instance_logs FOR EACH ROW
  WHEN ((NEW.details->'plan_control_session') IS DISTINCT FROM (OLD.details->'plan_control_session'))
  EXECUTE FUNCTION assistant_plan_private.freeze_admission();

-- A client-supplied trusted bit/JSON cannot masquerade as a producer even on an unkeyed log.
CREATE FUNCTION assistant_plan_private.admit_marker() RETURNS trigger LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF (current_setting('role',true) IN ('service_role','postgres','supabase_admin') OR (current_setting('role',true)='none'
    AND session_user=current_user AND current_user IN ('service_role','postgres','supabase_admin'))) IS NOT TRUE THEN
    RAISE insufficient_privilege USING MESSAGE='Plan control session is server owned'; END IF;
  IF NEW.log_type IS DISTINCT FROM 'user_action' OR NEW.trusted_user_action IS NOT TRUE OR NEW.user_id IS NULL
    OR (NEW.details @> '{"status":"running","prompt_source":"assistant_route","plan_control_session":true,"execution_mode":"direct"}') IS NOT TRUE
    OR (NEW.details->>'ask_request_sha256' COLLATE "C" ~ '^[0-9a-f]{64}$') IS NOT TRUE THEN
    RAISE check_violation USING MESSAGE='Keyed direct Ask admission required'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER assistant_plan_check_marker BEFORE INSERT ON public.instance_logs FOR EACH ROW
  WHEN (NEW.details ? 'plan_control_session') EXECUTE FUNCTION assistant_plan_private.admit_marker();

-- Attempt identity outlives deletion of the target plan. In particular a denied target
-- doesn't need to exist and a later insert of the same UUID must not replay the command.
CREATE TABLE assistant_plan_private.receipts (
  action_id uuid PRIMARY KEY REFERENCES public.instance_logs ON DELETE CASCADE,
  site_id uuid NOT NULL, instance_id uuid NOT NULL, user_id uuid NOT NULL, plan_id uuid NOT NULL,
  command text NOT NULL CHECK (command IN ('start','pause','cancel')),
  outcome text NOT NULL CHECK (outcome IN ('start_requested','paused','already_paused','cancelled',
    'already_cancelled','busy','denied','not_runnable','conflict'))
);
-- An accepted start owns the instance's ingress slot until the original action leaves running.
-- close_action retires the receipt on terminal status (including an explicit user Stop). No
-- deadline, heartbeat or plan status is proof a worker has stopped. No legacy plans are enrolled.
CREATE UNIQUE INDEX assistant_plan_one_running_start ON assistant_plan_private.receipts(instance_id)
  WHERE outcome='start_requested';

-- Separate from the log/receipt so erasing a turn cannot unlock paused/cancelled work. A
-- fresh start replaces this binding under the plan lock. It does not replace step history.
CREATE TABLE assistant_plan_private.bindings (
  plan_id uuid PRIMARY KEY REFERENCES public.instance_plans ON DELETE CASCADE,
  action_id uuid NOT NULL, status text NOT NULL CHECK (status IN ('in_progress','paused','cancelled'))
);
ALTER TABLE assistant_plan_private.receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_plan_private.bindings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA assistant_plan_private FROM PUBLIC,anon,authenticated,service_role;
REVOKE TRIGGER,TRUNCATE ON public.instance_logs,public.instance_plans FROM PUBLIC,anon,authenticated;

-- Before any newly admitted action can advance record_turn_heads, fence on the instance. An
-- AFTER INSERT trigger (ordered BEFORE ask_record_head) lets the PK arbitrator win on identical
-- deliveries, including a concurrently inserted same UUID. Even previously erased keyed IDs
-- must take the canonical 23505 path. A rejection rolls back the entire row and all triggers.
CREATE FUNCTION assistant_plan_private.guard_new_action() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET lock_timeout='2s' AS $$
BEGIN
  -- Don't let an unverified browser insert probe private erasure tombstones. Marked Ask actions
  -- require the real server producer; other insertions use the same trust gate as record_turn_heads.
  IF (current_setting('role',true) IN ('postgres','service_role','supabase_admin') OR
    (current_setting('role',true)='none' AND session_user=current_user)) IS NOT TRUE THEN RETURN NULL; END IF;
  IF EXISTS (SELECT FROM connector_result_private.direct_ask_submissions k WHERE k.action_id=NEW.id) THEN
    RAISE unique_violation USING MESSAGE='User action already reserved'; END IF;
  -- Requirement admission locks requirement then instance BEFORE INSERT. Never lock a plan,
  -- another action or a head here. SHARE coexists with other arrivals but not the RPC's FOR
  -- UPDATE. Re-read the indexed private slot AFTER the fence, with a fresh statement snapshot.
  PERFORM FROM public.remote_instances i WHERE i.id=NEW.instance_id FOR SHARE;
  -- The head is updated by every accepted trusted INSERT, even under repeatable read. For a
  -- non-default isolation level, also latch this epoch row so an older snapshot cannot miss a
  -- concurrent start (control stamps it below). Legacy instances need no history scan/fallback.
  IF current_setting('transaction_isolation')<>'read committed' THEN
    PERFORM FROM connector_result_private.record_turn_heads h WHERE h.instance_id=NEW.instance_id FOR SHARE;
  END IF;
  IF EXISTS (SELECT FROM assistant_plan_private.receipts r WHERE r.instance_id=NEW.instance_id AND r.outcome='start_requested') THEN
    RAISE EXCEPTION 'plan_execution_busy' USING ERRCODE='P0001'; END IF;
  RETURN NULL;
EXCEPTION WHEN lock_not_available OR serialization_failure THEN RAISE EXCEPTION 'plan_execution_busy' USING ERRCODE='P0001';
END $$;
CREATE TRIGGER aa_assistant_plan_hold_before_head AFTER INSERT ON public.instance_logs FOR EACH ROW
  WHEN (NEW.log_type='user_action' AND NEW.trusted_user_action) EXECUTE FUNCTION assistant_plan_private.guard_new_action();

-- Actor-explicit projection of current_user_site_role/user_can('update'). Do not execute either
-- as the service JWT or manufacture a user JWT. Site lock fences membership/license changes.
CREATE FUNCTION assistant_plan_private.can_control(s uuid,u uuid,c text) RETURNS boolean
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE primary_owner uuid; member public.site_members; manager boolean;
BEGIN
  SELECT user_id INTO primary_owner FROM public.sites WHERE id=s AND archived_at IS NULL FOR SHARE;
  IF NOT FOUND OR primary_owner IS NULL OR public.site_user_has_effective_access(s,u) IS NOT TRUE THEN RETURN false; END IF;
  PERFORM FROM auth.users WHERE id=u AND is_anonymous IS FALSE AND deleted_at IS NULL
    AND (banned_until IS NULL OR banned_until<=clock_timestamp()) FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  -- Restriction writers can lock member before site; never wait in reverse order.
  PERFORM FROM public.site_members WHERE user_id=u ORDER BY id FOR UPDATE NOWAIT;
  PERFORM FROM public.site_ownership WHERE site_id=s AND user_id=u FOR SHARE;
  manager := primary_owner=u OR FOUND;
  IF primary_owner<>u THEN
    SELECT * INTO member FROM public.site_members m WHERE m.site_id=s AND m.user_id=u AND m.status='active'
      AND NOT m.manually_disabled AND public.site_member_has_access_seat(m.id) IS TRUE;
    IF NOT FOUND THEN RETURN false; END IF;
    manager := manager OR member.role IN ('owner','admin');
    IF manager IS NOT TRUE AND (member.role IS DISTINCT FROM 'collaborator' OR
      (member.blocked_screens && ARRAY['aiWorkspace','robots']::text[]) IS DISTINCT FROM false) THEN RETURN false; END IF;
  END IF;
  RETURN (manager OR c <> 'cancel') AND NOT EXISTS (
    SELECT FROM public.site_members m JOIN public.site_member_location_restrictions r
      ON (r.site_id,r.site_member_id)=(m.site_id,m.id) JOIN public.sites other ON other.id=m.site_id
    WHERE m.user_id=u AND (public.site_user_has_effective_access(other.id,u) IS TRUE AND
      (other.user_id=u OR (m.status='active' AND public.site_member_has_access_seat(m.id) IS TRUE AND
        (m.role IN ('owner','admin') OR EXISTS (SELECT FROM public.site_ownership o WHERE o.site_id=other.id AND o.user_id=u))))) IS NOT TRUE);
END $$;

CREATE FUNCTION assistant_plan_private.fresh_turn(d jsonb, writing boolean) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT d @> '{"prompt_source":"assistant_route","status":"running","plan_control_session":true,"execution_mode":"direct"}'
    AND (d->>'ask_request_sha256') COLLATE "C" ~ '^[0-9a-f]{64}$' AND d->>'instance_node_id' IS NULL
    AND NOT (d ?| ARRAY['gear_independent_turn','ask_linked_record_ids'])
    AND snap @> '{"version":1,"respawnCount":0,"execution":{"executionMode":"direct","callerSource":"interactive","catalogUserSession":true,"useSdkTools":false}}'
    AND exec->'customTools'='[]'::jsonb AND coalesce(exec->'expectedResultsAmount','1')='1'::jsonb
    AND coalesce(exec->>'systemPrompt','answer') IN ('','answer')
    AND NOT (exec ?| ARRAY['agentType','userPhone','instanceNodeId','connectorIdHint','toolOverrides','approvedImport','resumePlanId'])
    AND NOT (snap ?| ARRAY['lease_token','conversationOnly','settledRecovery','settledTurnPending','restrictedTurnEvidence',
      'uncertainToolEffect','interruptionContext','retryNotBefore','stepRetry'])
    AND (snap @> '{"inFlight":true,"inFlightKind":"turn"}' OR (NOT writing AND
      ((snap @> '{"inFlight":false}' AND NOT snap ? 'inFlightKind') OR snap @> '{"inFlight":true,"inFlightKind":"plan"}')))
  FROM (SELECT d->'assistant_recovery' AS snap, d#>'{assistant_recovery,execution}' AS exec) checkpoint;
$$;

CREATE FUNCTION assistant_plan_private.action_admitted(s uuid,i uuid,u uuid,a uuid,writing boolean) RETURNS boolean
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  -- The server-only head, not a user-writable trusted_user_action or timestamp, is authority.
  PERFORM FROM connector_result_private.record_turn_heads h JOIN public.instance_logs l
    ON (l.instance_id,l.id,l.created_at)=(h.instance_id,h.action_id,h.created_at)
    JOIN connector_result_private.direct_ask_submissions k ON k.action_id=l.id
    WHERE (l.site_id,l.instance_id,l.user_id,l.id)=(s,i,u,a) AND l.log_type='user_action' AND l.trusted_user_action
      AND assistant_plan_private.fresh_turn(l.details,writing) IS TRUE FOR SHARE OF h,l;
  RETURN FOUND;
END $$;

CREATE FUNCTION assistant_plan_private.managed(d jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT jsonb_typeof(coalesce(d,'{}')) IS DISTINCT FROM 'object' OR coalesce(d,'{}') ?| ARRAY['requirement_id','requirementId',
    'backlog_item_id','workflow_id','template_plan_id','workflow_run_id','trigger_id','trigger_payload','schedule_id','scheduled_at','workflow_trigger_id','managed_by']
    OR coalesce(d->'workflow_run','false') <> 'false'::jsonb OR coalesce(d->'workflow_template','false') <> 'false'::jsonb
    OR coalesce(d->'scheduled','false') <> 'false'::jsonb OR coalesce(d->'managed','false') <> 'false'::jsonb
    OR coalesce(d->'workflow_managed','false') <> 'false'::jsonb OR coalesce(d->'is_template','false') <> 'false'::jsonb;
$$;

-- Bindings are authoritative even for disabled triggers/finished scheduled runs that reference
-- this exact plan. A missing or malformed requirement association is not a standalone grant.
CREATE FUNCTION assistant_plan_private.standalone(i public.remote_instances,p public.instance_plans) RETURNS boolean
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT NOT (assistant_plan_private.managed(i.metadata) OR assistant_plan_private.managed(i.configuration)
    OR assistant_plan_private.managed(p.metadata) OR i.command_id IS NOT NULL OR p.command_id IS NOT NULL OR p.parent_plan_id IS NOT NULL
    OR public.procurement_workflow_instance_is_private(i.id) OR cardinality(public.robot_instance_requirement_candidates(i.id)) IS DISTINCT FROM 0
    OR EXISTS (SELECT FROM public.instance_plans child WHERE child.parent_plan_id=p.id)
    OR EXISTS (SELECT FROM public.workflow_triggers t WHERE t.template_plan_id=p.id OR (t.instance_id=i.id AND t.enabled))
    OR EXISTS (SELECT FROM public.instance_plans q WHERE q.instance_id=i.id AND q.id<>p.id AND q.status IN ('active','in_progress','pending','paused','blocked') AND assistant_plan_private.managed(q.metadata))
    OR EXISTS (SELECT FROM public.workflow_runs r WHERE r.template_plan_id=p.id OR r.run_plan_id=p.id
      OR (r.instance_id=i.id AND (r.status NOT IN ('completed','failed','cancelled') OR r.claim_token IS NOT NULL AND r.completed_at IS NULL)))
    OR EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.steps)='array' THEN p.steps ELSE '[]' END) x
      WHERE assistant_plan_private.managed(x->'metadata') OR x ?| ARRAY['requirement_id','backlog_item_id']));
$$;

-- The executor consumes an exhausted checkpoint, never the original prompt. Unknown/partially
-- written checkpoints are not evidence that a tool finished. Don't clear them, even on cancel.
CREATE FUNCTION assistant_plan_private.unsafe_step(x jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT coalesce(x->>'status','') IN ('running','active','in-progress') OR
    ((x->>'status'='in_progress' OR cp IS NOT NULL) AND NOT coalesce(
      x->>'status' IN ('in_progress','cancelled','canceled') AND cp @> '{"version":1,"state":"exhausted"}'
      AND jsonb_typeof(cp->'messages')='array' AND cp->'messages'<>'[]'::jsonb
      AND NOT cp ?| ARRAY['uncertainToolEffect','inFlightSince','lease_token'] AND NOT cp @> '{"inFlight":true}',false)) OR
    coalesce(x->>'infrastructure_waiting','false') <> 'false' OR coalesce(x->>'infrastructure_circuit_open','false') <> 'false'
    OR x->>'infra_retry_after' IS NOT NULL OR (x->>'status'='pending' AND x->>'started_at' IS NOT NULL)
  FROM (SELECT nullif(x#>'{result,assistant_execution}','null'::jsonb) AS cp) checkpoint;
$$;

CREATE FUNCTION assistant_plan_private.busy(i public.remote_instances,p uuid,a uuid,c text) RETURNS boolean
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  -- Caller holds the instance FOR UPDATE (blocks FK inserts) and has locked sibling plans.
  -- Fence a concurrent pending node or idle workspace becoming active after our check.
  PERFORM FROM public.instance_nodes n WHERE n.instance_id=i.id ORDER BY n.id FOR SHARE NOWAIT;
  PERFORM FROM public.assistant_workspaces w WHERE w.instance_id=i.id FOR SHARE NOWAIT;
  RETURN i.provider_instance_id IS NOT NULL OR i.status IN ('starting','stopping')
    OR coalesce(i.metadata->>'active_sandbox_id',i.metadata->>'sandbox_id',
      i.configuration->>'active_sandbox_id',i.configuration->>'sandbox_id') IS NOT NULL
    OR EXISTS (SELECT FROM public.instance_nodes n WHERE n.instance_id=i.id AND n.status IN ('running','in_progress','active'))
    OR EXISTS (SELECT FROM public.assistant_workspaces w WHERE w.instance_id=i.id AND
      (w.site_id<>i.site_id OR w.lease_token IS NOT NULL OR w.lease_expires_at IS NOT NULL))
    OR EXISTS (SELECT FROM public.instance_plans q WHERE q.instance_id=i.id AND
      (q.site_id IS DISTINCT FROM i.site_id OR q.metadata->>'active_sandbox_id' IS NOT NULL OR q.metadata->>'sandbox_id' IS NOT NULL
      OR (q.id<>p AND q.status IN ('pending','active','in_progress','paused') AND jsonb_typeof(q.steps) IS DISTINCT FROM 'array')
      OR EXISTS (SELECT FROM jsonb_array_elements(CASE WHEN jsonb_typeof(q.steps)='array' THEN q.steps ELSE '[]' END) x
        WHERE coalesce(x->>'sandbox_id',x->>'active_sandbox_id',x#>>'{metadata,sandbox_id}',x#>>'{metadata,active_sandbox_id}') IS NOT NULL
          OR (assistant_plan_private.unsafe_step(x) AND NOT (q.id=p AND c='read' AND coalesce(x#>'{result,assistant_execution}' @>
            jsonb_build_object('state','running','plan_control_action_id',a),false))))))
    OR EXISTS (SELECT FROM public.instance_logs l WHERE l.instance_id=i.id AND l.id<>a AND l.log_type='user_action'
      AND l.details->>'status'='running');
END $$;

-- Bind even a tag copied from a previous execution to the REAL current Ask receipt. The
-- old/new row comparison runs on the locked plan, before any runner can acknowledge its write.
CREATE FUNCTION assistant_plan_private.guard_plan_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b assistant_plan_private.bindings; step jsonb; cp jsonb; prior jsonb; server_write boolean; inst public.remote_instances;
BEGIN
  SELECT * INTO b FROM assistant_plan_private.bindings WHERE plan_id=OLD.id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF (NEW.id,NEW.instance_id,NEW.site_id,NEW.user_id) IS DISTINCT FROM (OLD.id,OLD.instance_id,OLD.site_id,OLD.user_id) THEN
    RAISE check_violation USING MESSAGE='Controlled plan scope is immutable'; END IF;
  IF b.status IN ('paused','cancelled') AND (NEW.status IS DISTINCT FROM b.status OR
    (NEW.steps IS DISTINCT FROM OLD.steps AND NOT (b.status='cancelled' AND OLD.status<>'cancelled')) OR
    (OLD.status='cancelled' AND (NEW.completed_at,NEW.completion_reason) IS DISTINCT FROM (OLD.completed_at,OLD.completion_reason))) THEN
    RAISE check_violation USING MESSAGE='Stopped plan cannot accept stale execution writes'; END IF;
  server_write := current_setting('role',true) IN ('postgres','service_role','supabase_admin') OR
    (current_setting('role',true)='none' AND session_user=current_user);
  IF server_write IS NOT TRUE THEN
    IF (to_jsonb(NEW)-ARRAY['status','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','updated_at'])
      OR (NEW.status IS DISTINCT FROM OLD.status AND NEW.status<>'paused') THEN
      RAISE insufficient_privilege USING MESSAGE='Controlled plan is server managed'; END IF;
  END IF;
  IF NEW.steps IS DISTINCT FROM OLD.steps THEN
    IF jsonb_typeof(NEW.steps) IS DISTINCT FROM 'array' OR EXISTS (SELECT FROM jsonb_array_elements(OLD.steps) x
      WHERE x->>'status' IN ('completed','cancelled','canceled','skipped') AND NOT EXISTS (SELECT FROM jsonb_array_elements(NEW.steps) y WHERE y=x)) THEN
      RAISE check_violation USING MESSAGE='Completed plan evidence is immutable'; END IF;
    IF b.status='in_progress' THEN
      FOR step IN SELECT value FROM jsonb_array_elements(NEW.steps) LOOP
        cp := step#>'{result,assistant_execution}';
        IF cp->>'state'='running' OR step->>'status'='in_progress' THEN
          SELECT x INTO prior FROM jsonb_array_elements(OLD.steps) x WHERE x->>'id'=step->>'id';
          IF prior IS DISTINCT FROM step AND (cp->>'state'='running' OR prior#>>'{result,assistant_execution,state}' IS DISTINCT FROM 'running') THEN
            -- The runner re-reads before entering each step. Close its final read/write gap:
            -- recheck authorization and authoritative bindings at the actual effect checkpoint.
            -- We already hold the plan; never wait backwards on a concurrent controller's parent.
            SELECT * INTO inst FROM public.remote_instances i WHERE (i.id,i.site_id,i.user_id)=(NEW.instance_id,NEW.site_id,NEW.user_id)
              AND NOT i.is_archived AND i.status IN ('pending','running','uninstantiated') FOR UPDATE NOWAIT;
            IF NOT FOUND OR cp->>'state' IS DISTINCT FROM 'running' OR cp->>'plan_control_action_id' IS DISTINCT FROM b.action_id::text
              OR NEW.status<>'in_progress' OR assistant_plan_private.standalone(inst,NEW) IS NOT TRUE
              OR assistant_plan_private.can_control(NEW.site_id,NEW.user_id,'start') IS NOT TRUE
              OR NOT EXISTS (SELECT FROM assistant_plan_private.receipts r WHERE (r.action_id,r.site_id,r.instance_id,r.user_id,r.plan_id)=
                (b.action_id,NEW.site_id,NEW.instance_id,NEW.user_id,NEW.id) AND r.outcome='start_requested'
                AND assistant_plan_private.action_admitted(r.site_id,r.instance_id,r.user_id,r.action_id,false)) THEN
              RAISE check_violation USING MESSAGE='Current plan execution receipt required'; END IF;
          END IF;
        END IF;
      END LOOP;
    END IF;
  END IF;
  -- A stop by another path permanently retires the start, even if an old writer later
  -- tries to restore in_progress. The private binding cannot be removed with the log.
  IF b.status='in_progress' AND NEW.status IN ('paused','cancelled') THEN
    UPDATE assistant_plan_private.bindings SET status=NEW.status WHERE plan_id=OLD.id;
  ELSIF b.status='in_progress' AND NEW.status NOT IN ('in_progress','active') THEN
    DELETE FROM assistant_plan_private.bindings WHERE plan_id=OLD.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER assistant_plan_write_fence BEFORE UPDATE ON public.instance_plans FOR EACH ROW
  EXECUTE FUNCTION assistant_plan_private.guard_plan_write();

-- Stop/cancel on the action itself revokes its handoff irreversibly, even if a late server
-- response merges an old running status. Don't remove the plan's paused/cancelled write fence.
CREATE FUNCTION assistant_plan_private.close_action() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  UPDATE assistant_plan_private.receipts SET outcome='conflict' WHERE action_id=NEW.id AND outcome='start_requested';
  RETURN NULL;
END $$;
CREATE TRIGGER assistant_plan_close_action AFTER UPDATE ON public.instance_logs FOR EACH ROW
  WHEN (OLD.details->'plan_control_session'='true'::jsonb AND OLD.details->>'status'='running'
    AND NEW.details->>'status' IS DISTINCT FROM 'running') EXECUTE FUNCTION assistant_plan_private.close_action();

CREATE FUNCTION assistant_plan_private.result(o text,p uuid) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT jsonb_build_object('outcome',o) || CASE WHEN o IN ('start_requested','paused','cancelled','already_paused','already_cancelled')
    THEN jsonb_build_object('plan_id',p) ELSE '{}'::jsonb END;
$$;

-- Only the two public wrappers call this routine. Reads cannot allocate or mutate a receipt.
CREATE FUNCTION assistant_plan_private.control(s uuid,i uuid,u uuid,a uuid,target uuid,c text,reading boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path='' AS $$
DECLARE inst public.remote_instances; p public.instance_plans; r assistant_plan_private.receipts;
  answer text; bound_status text; changed_steps jsonb; now_at timestamptz; replay boolean;
  rejected jsonb := CASE WHEN NOT reading THEN '{"outcome":"denied"}'::jsonb END;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE serialization_failure; END IF;
  IF s IS NULL OR i IS NULL OR u IS NULL OR a IS NULL THEN RETURN rejected; END IF;
  IF reading THEN
    SELECT * INTO r FROM assistant_plan_private.receipts WHERE (action_id,site_id,instance_id,user_id)=(a,s,i,u);
    IF NOT FOUND THEN RETURN NULL; END IF;
    target := r.plan_id; c := r.command;
  END IF;
  IF target IS NULL OR c IS NULL OR c NOT IN ('start','pause','cancel') THEN RETURN rejected; END IF;
  -- Check an ordinary mutation role first. A non-manager's cancel still consumes the action
  -- once that action has been authenticated, but it cannot disclose even a valid plan UUID.
  IF assistant_plan_private.can_control(s,u,'start') IS NOT TRUE THEN RETURN rejected; END IF;
  SELECT * INTO inst FROM public.remote_instances WHERE (id,site_id,user_id)=(i,s,u) AND NOT is_archived FOR UPDATE;
  IF NOT FOUND OR assistant_plan_private.action_admitted(s,i,u,a,NOT reading) IS NOT TRUE THEN RETURN rejected; END IF;
  IF NOT reading THEN
    SELECT * INTO r FROM assistant_plan_private.receipts WHERE action_id=a;
    IF FOUND AND (r.site_id,r.instance_id,r.user_id,r.plan_id,r.command) IS DISTINCT FROM (s,i,u,target,c) THEN
      RETURN '{"outcome":"conflict"}'; END IF;
  END IF;
  replay := r.action_id IS NOT NULL;
  -- Match the quiescent-cancel lock order: the parent fences new bindings; then take plans
  -- in UUID order. A live writer wins on contention; never steal a lease or another plan.
  PERFORM FROM public.instance_plans q WHERE q.instance_id=i ORDER BY q.id FOR UPDATE NOWAIT;
  SELECT * INTO p FROM public.instance_plans WHERE (id,instance_id,site_id,user_id)=(target,i,s,u);
  -- A same-instance trigger or finished run can become active without changing its FK.
  PERFORM FROM public.workflow_runs w WHERE w.instance_id=i ORDER BY w.id FOR SHARE NOWAIT;
  PERFORM FROM public.workflow_triggers t WHERE t.instance_id=i ORDER BY t.id FOR SHARE NOWAIT;
  IF p.id IS NULL OR (c='cancel' AND assistant_plan_private.can_control(s,u,'cancel') IS NOT TRUE) THEN answer := 'denied';
  ELSIF assistant_plan_private.standalone(inst,p) IS NOT TRUE THEN answer := 'denied';
  ELSIF replay THEN
    -- Replaying a decision never performs it a second time. Success is live evidence only:
    -- deleting/recreating a plan with the same UUID, an external stop, or a new action retires it.
    IF r.outcome IN ('start_requested','paused','already_paused','cancelled','already_cancelled') THEN
      bound_status := CASE c WHEN 'start' THEN 'in_progress' WHEN 'pause' THEN 'paused' ELSE 'cancelled' END;
      IF p.status IS DISTINCT FROM bound_status OR NOT EXISTS (SELECT FROM assistant_plan_private.bindings b
        WHERE (b.plan_id,b.action_id,b.status)=(p.id,a,bound_status)) OR (c='start' AND
          (inst.status NOT IN ('pending','running','uninstantiated') OR assistant_plan_private.busy(inst,p.id,a,'read'))) THEN
        RETURN CASE WHEN NOT reading THEN '{"outcome":"conflict"}'::jsonb END;
      END IF;
    END IF;
    RETURN assistant_plan_private.result(r.outcome,p.id);
  ELSIF assistant_plan_private.busy(inst,p.id,a,c) THEN answer := 'busy';
  ELSIF jsonb_typeof(p.steps) IS DISTINCT FROM 'array' THEN answer := 'not_runnable';
  ELSIF EXISTS (SELECT FROM jsonb_array_elements(p.steps) x WHERE jsonb_typeof(x)<>'object' OR
    jsonb_typeof(x->'id') IS DISTINCT FROM 'string' OR btrim(x->>'id')='' OR
    coalesce(x->>'status','') NOT IN ('pending','in_progress','paused','blocked','completed','failed','cancelled','canceled','skipped'))
    OR EXISTS (SELECT FROM jsonb_array_elements(p.steps) x GROUP BY x->>'id' HAVING count(*)>1) THEN answer := 'not_runnable';
  ELSIF c='start' AND p.status IN ('pending','active','in_progress','paused') AND inst.status IN ('pending','running','uninstantiated')
    AND EXISTS (SELECT FROM jsonb_array_elements(p.steps) x WHERE x->>'status' IN ('pending','in_progress'))
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(p.steps) x WHERE x->>'status' IN ('failed','paused','blocked')) THEN answer := 'start_requested';
  ELSIF c='pause' AND p.status='paused' THEN answer := 'already_paused';
  ELSIF c='pause' AND p.status IN ('pending','active','in_progress') THEN answer := 'paused';
  ELSIF c='cancel' AND p.status='cancelled' AND NOT EXISTS (SELECT FROM jsonb_array_elements(p.steps) x
    WHERE x->>'status' IN ('pending','in_progress','paused','blocked')) THEN answer := 'already_cancelled';
  ELSIF c='cancel' AND p.status IN ('pending','active','in_progress','paused','blocked') THEN answer := 'cancelled';
  ELSE answer := 'not_runnable'; END IF;
  IF replay THEN RETURN CASE WHEN NOT reading THEN assistant_plan_private.result(answer,NULL) END; END IF;
  IF reading THEN RETURN NULL; END IF;

  IF answer='start_requested' THEN
    -- Bump the MVCC version without advancing the original action. Even a trusted arrival
    -- in a pre-start REPEATABLE READ transaction must see our epoch or lose serialization.
    UPDATE connector_result_private.record_turn_heads h SET action_id=h.action_id WHERE (h.instance_id,h.action_id)=(i,a);
    IF NOT FOUND THEN RAISE serialization_failure; END IF;
  END IF;
  INSERT INTO assistant_plan_private.receipts VALUES (a,s,i,u,target,c,answer);
  IF answer IN ('start_requested','paused','already_paused','cancelled','already_cancelled') THEN
    bound_status := CASE c WHEN 'start' THEN 'in_progress' WHEN 'pause' THEN 'paused' ELSE 'cancelled' END;
    INSERT INTO assistant_plan_private.bindings(plan_id,action_id,status) VALUES(target,a,bound_status)
      ON CONFLICT (plan_id) DO UPDATE SET action_id=excluded.action_id,status=excluded.status;
    now_at := clock_timestamp();
    IF answer='cancelled' THEN
      SELECT coalesce(jsonb_agg(CASE WHEN x->>'status' IN ('pending','in_progress','paused','blocked') THEN
        x || jsonb_build_object('status','cancelled','cancelled_at',now_at,'cancellation_reason','Cancelled by project manager')
        ELSE x END ORDER BY ord),'[]') INTO changed_steps FROM jsonb_array_elements(p.steps) WITH ORDINALITY st(x,ord);
      UPDATE public.instance_plans SET status=bound_status,steps=changed_steps,completed_at=coalesce(completed_at,now_at),
        completion_reason='Cancelled by project manager',updated_at=now_at WHERE id=p.id;
    ELSIF answer='start_requested' THEN
      UPDATE public.instance_plans SET status=bound_status,started_at=coalesce(started_at,now_at),updated_at=now_at WHERE id=p.id;
    ELSIF answer='paused' THEN UPDATE public.instance_plans SET status=bound_status,updated_at=now_at WHERE id=p.id;
    END IF;
    IF NOT EXISTS (SELECT FROM public.instance_plans q WHERE (q.id,q.instance_id,q.site_id,q.user_id,q.status)=(target,i,s,u,bound_status)
      AND q.steps IS NOT DISTINCT FROM coalesce(changed_steps,p.steps)) THEN
      RAISE check_violation USING MESSAGE='Plan transition was not acknowledged'; END IF;
  END IF;
  RETURN assistant_plan_private.result(answer,target);
EXCEPTION WHEN lock_not_available OR deadlock_detected OR serialization_failure THEN
  RETURN CASE WHEN NOT reading THEN '{"outcome":"conflict"}'::jsonb END;
WHEN SQLSTATE 'PT409' THEN -- Legacy requirement association could not be resolved.
  RETURN rejected;
END $$;

CREATE FUNCTION public.control_assistant_instance_plan(p_site_id uuid,p_instance_id uuid,p_user_id uuid,p_action_id uuid,p_plan_id uuid,p_command text)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $$
  SELECT assistant_plan_private.control(p_site_id,p_instance_id,p_user_id,p_action_id,p_plan_id,p_command,false);
$$;
CREATE FUNCTION public.read_assistant_plan_control(p_site_id uuid,p_instance_id uuid,p_user_id uuid,p_action_id uuid)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' SET lock_timeout='3s' AS $$
  SELECT assistant_plan_private.control(p_site_id,p_instance_id,p_user_id,p_action_id,NULL,NULL,true);
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA assistant_plan_private FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.control_assistant_instance_plan(uuid,uuid,uuid,uuid,uuid,text),public.read_assistant_plan_control(uuid,uuid,uuid,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.control_assistant_instance_plan(uuid,uuid,uuid,uuid,uuid,text),public.read_assistant_plan_control(uuid,uuid,uuid,uuid) TO service_role;
NOTIFY pgrst,'reload schema';
COMMIT;
