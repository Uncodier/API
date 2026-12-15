DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    PERFORM fixture.check_bool(has_function_privilege(r,'public.pause_orphan_plan(uuid,uuid,text)','EXECUTE'),
      r='service_role','stop RPC grant '||r);
  END LOOP;
END $$;
SET ROLE service_role;
SELECT fixture.action(410,'{}',2,40); SELECT fixture.birth(411,410);
SELECT fixture.check_bool(fixture.enqueue(411,410),true,'interruption setup');
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery}',
  ((details->'assistant_recovery')-'inFlightKind') || '{"inFlight":false}') WHERE id=fixture.id(410);
SELECT fixture.done(410);
RESET ROLE;
-- Start an independent ingress snapshot before the claim; after the claim it
-- must not advance the head without seeing/retiring that authority.
SELECT dblink_connect('old_head',format('host=%s port=%s dbname=offline_plan_control user=%s',current_setting('unix_socket_directories'),current_setting('port'),current_user));
SELECT dblink_exec('old_head','BEGIN ISOLATION LEVEL REPEATABLE READ');
SELECT * FROM dblink('old_head','SELECT count(*) FROM assistant_plan_private.orphans') t(n bigint);
SET ROLE service_role;
SELECT (public.claim_ready_orphan_plan(fixture.id(411))->>'claim_id')::uuid AS token \gset
RESET ROLE;
SELECT dblink_exec('old_head',$q$DO $$ BEGIN BEGIN PERFORM fixture.action(412,'{}',2,40);
  RAISE EXCEPTION 'Stale snapshot advanced head'; EXCEPTION WHEN SQLSTATE 'P0001' THEN
    IF SQLERRM<>'plan_execution_busy' THEN RAISE; END IF; WHEN serialization_failure THEN NULL; END; END $$ $q$);
SELECT dblink_exec('old_head','ROLLBACK'); SELECT dblink_disconnect('old_head');
SET ROLE service_role;
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(411),fixture.id(999),'interrupted'),false,'wrong claim');
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(411),:'token','bogus'),false,'bad reason');
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(411),:'token',NULL),false,'missing reason');
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(411),:'token'),true,'claim remains active');
UPDATE instance_plans SET steps=jsonb_set(steps,'{0}',steps->0 || jsonb_build_object('status','in_progress','result',
  jsonb_build_object('assistant_execution',jsonb_build_object('version',1,'state','running','orphan_plan_claim_id',:'token')))) WHERE id=fixture.id(411);
SELECT steps AS evidence FROM instance_plans WHERE id=fixture.id(411) \gset
BEGIN;
SELECT fixture.action(412,'{}',2,40);
SELECT fixture.check_bool(status='paused' AND completion_reason='interrupted' AND steps=:'evidence'::jsonb,true,'atomic head stop preserves checkpoint') FROM instance_plans WHERE id=fixture.id(411);
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(411),:'token'),false,'superseded');
SELECT fixture.hidden(411); SELECT fixture.outcome(fixture.cmd(412,'start',411,2,40),'busy');
DO $$ BEGIN BEGIN UPDATE instance_plans SET steps='[]',status='in_progress' WHERE id=fixture.id(411);
  RAISE EXCEPTION 'Stale progress accepted'; EXCEPTION WHEN check_violation THEN NULL; END; END $$;
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(411),:'token','insufficient_credits'),false,'late stop');
ROLLBACK;
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(411),:'token'),true,'rollback restored head and claim');
BEGIN;
RESET ROLE; UPDATE site_members SET manually_disabled=true WHERE user_id=fixture.id(2);
SET ROLE service_role;
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(411),:'token'),false,'access revoked');
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(411),:'token','reconciliation_required'),true,'inactive exact token can stop');
SELECT fixture.check_bool(status='paused' AND completion_reason='reconciliation_required' AND steps=:'evidence'::jsonb,true,'inactive stop preserves evidence') FROM instance_plans WHERE id=fixture.id(411);
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(411),:'token','interrupted'),false,'repeated stop is inert');
ROLLBACK;
-- Known pre-effect denial: only a still-authorized worker can first CAS its
-- acknowledged continuation, not the stop-only RPC. Manual start can consume it.
SELECT updated_at AS revision FROM instance_plans WHERE id=fixture.id(411) \gset
UPDATE instance_plans SET steps=jsonb_set(steps,'{0,result,assistant_execution}',(steps#>'{0,result,assistant_execution}') ||
  '{"state":"exhausted","messages":[{"role":"user","content":"Continue the saved step"}]}') WHERE id=fixture.id(411) AND updated_at=:'revision';
SELECT steps AS resumable FROM instance_plans WHERE id=fixture.id(411) \gset
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(411),:'token','insufficient_credits'),true,'billing stop');
SELECT fixture.check_bool(status='paused' AND completion_reason='insufficient_credits' AND steps=:'resumable'::jsonb,true,'visible billing denial') FROM instance_plans WHERE id=fixture.id(411);
SELECT fixture.hidden(411); SELECT fixture.action(413,'{}',2,40);
BEGIN;
UPDATE instance_plans SET completion_reason='Manual review' WHERE id=fixture.id(411);
SELECT fixture.outcome(fixture.cmd(413,'start',411,2,40),'start_requested',411);
SELECT fixture.check_bool(completion_reason='Manual review',true,'preserve unrelated reason on manual resume') FROM instance_plans WHERE id=fixture.id(411);
ROLLBACK;
SELECT fixture.outcome(fixture.cmd(413,'start',411,2,40),'start_requested',411);
SELECT fixture.check_bool(public.pause_orphan_plan(fixture.id(411),:'token','interrupted'),false,'late worker cannot stop new owner');
SELECT fixture.check_bool(status='in_progress' AND completion_reason IS NULL AND steps=:'resumable'::jsonb,true,'new manual authority intact') FROM instance_plans WHERE id=fixture.id(411);
SELECT fixture.done(413); SELECT fixture.action(414,'{}',2,40);
SELECT fixture.outcome(fixture.cmd(414,'pause',411,2,40),'paused',411);
SELECT fixture.check_bool(status='paused' AND completion_reason IS NULL,true,'later manual pause has no stale billing reason') FROM instance_plans WHERE id=fixture.id(411);
-- Reserved text set manually after resumption is no longer an orphan stop.
UPDATE instance_plans SET completion_reason='interrupted' WHERE id=fixture.id(411);
SELECT fixture.done(414); SELECT fixture.action(415,'{}',2,40);
SELECT fixture.outcome(fixture.cmd(415,'start',411,2,40),'start_requested',411);
SELECT fixture.check_bool(completion_reason='interrupted',true,'manual reason without protected provenance remains intact') FROM instance_plans WHERE id=fixture.id(411);
RESET ROLE;
\echo Local orphan interruption, evidence retention, stale ingress and authorized manual resume passed.
