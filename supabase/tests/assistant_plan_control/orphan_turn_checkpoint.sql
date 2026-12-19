-- Exercise the SQL used by startOrphanTurn / updateInstancePlanCore. No tools
-- are called: only an UPDATE RETURNING row can acknowledge a pre-write gate.
BEGIN;
INSERT INTO remote_instances(id,site_id,user_id) VALUES(fixture.id(420),fixture.id(10),fixture.id(2));

-- The runner sends merged steps from its snapshot, not a patch against the
-- latest row. Include its summary columns, owner filters and revision fence.
CREATE FUNCTION fixture.turn_cas(revision timestamptz, snapshot jsonb, checkpoint jsonb, started text)
RETURNS SETOF timestamptz LANGUAGE sql AS $$
  UPDATE public.instance_plans SET steps=jsonb_build_array((snapshot->0) || jsonb_build_object(
    'status','in_progress','started_at',started,'completed_at',NULL,'error_message',NULL,
    'updated_at',clock_timestamp(),'result',jsonb_build_object('assistant_execution',checkpoint))),
    steps_total=1,steps_completed=0,progress_percentage=0,updated_at=clock_timestamp()
  WHERE id=fixture.id(422) AND site_id=fixture.id(10) AND instance_id=fixture.id(420)
    AND user_id=fixture.id(2) AND status='in_progress' AND updated_at=revision
  RETURNING updated_at;
$$;
SET LOCAL ROLE service_role;
SELECT fixture.action(421,'{}',2,420);
INSERT INTO instance_plans(id,site_id,instance_id,user_id,status,metadata,steps)
VALUES(fixture.id(422),fixture.id(10),fixture.id(420),fixture.id(2),'blocked',
  jsonb_build_object('orphan_plan_action_id',fixture.id(421)),
  '[{"id":"a","order":1,"title":"Report","instructions":"List records.","status":"pending","metadata":{}}]');
UPDATE instance_plans SET status='pending' WHERE id=fixture.id(422);
SELECT fixture.check_bool(public.enqueue_ready_orphan_plan(fixture.id(422),fixture.id(10),fixture.id(420),
  fixture.id(2),fixture.id(421)),true,'enqueue fresh orphan');
UPDATE instance_logs SET details=jsonb_set(details,'{assistant_recovery}',
  ((details->'assistant_recovery')-'inFlightKind') || '{"inFlight":false}') WHERE id=fixture.id(421);
SELECT fixture.done(421);
SELECT public.claim_ready_orphan_plan(fixture.id(422))->>'claim_id' AS claim \gset
SELECT updated_at AS initial_rev, steps AS initial_steps FROM instance_plans WHERE id=fixture.id(422) \gset
SELECT jsonb_build_object('version',1,'resultContractVersion',2,'orphan_plan_claim_id',:'claim',
  'turns',0,'state','exhausted','messages','[{"role":"user","content":"Execute step 1: Report. List records."}]'::jsonb) AS read_cp,
  to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started \gset
SELECT rev AS read_ack FROM fixture.turn_cas(:'initial_rev',:'initial_steps',:'read_cp',:'started') rev \gset
\if :{?test_read_handoff}
SAVEPOINT before_retry;
SELECT rev FROM fixture.turn_cas(:'read_ack',:'initial_steps',:'read_cp'::jsonb || '{"turns":1,"messages":[{"role":"assistant","content":"Checked"}]}',:'started') rev;
SELECT fixture.hidden(422);
RESET ROLE;
UPDATE assistant_plan_private.orphans SET watchdog_at=now()-interval '1 second' WHERE plan_id=fixture.id(422) AND watchdog_at IS NOT NULL;
SET LOCAL ROLE service_role;
SELECT fixture.check_bool(public.claim_ready_orphan_plan(fixture.id(422))->>'resume_step'='a',true,'settled turn watchdog');
SELECT fixture.hidden(422);
ROLLBACK TO before_retry;
SELECT fixture.check_bool(public.defer_orphan_read(fixture.id(422),:'claim','a',120000),true,'defer settled read');
SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(422),:'claim'),false,'sleeping claim');
SELECT fixture.hidden(422);
RESET ROLE;
UPDATE assistant_plan_private.orphans SET retry_at=now()-interval '1 second' WHERE plan_id=fixture.id(422);
SET LOCAL ROLE service_role;
SELECT fixture.check_bool(fixture.id(422) IN (SELECT public.list_ready_orphan_plans()),true,'retry due');
SELECT fixture.check_bool(public.claim_ready_orphan_plan(fixture.id(422))->>'resume_step'='a',true,'resume once');
SELECT fixture.hidden(422);
ROLLBACK TO before_retry;
UPDATE instance_plans SET status='paused' WHERE id=fixture.id(422);
SELECT fixture.check_bool(completion_reason='pause_unclassified',true,'unknown pause fenced') FROM instance_plans WHERE id=fixture.id(422);
SELECT fixture.hidden(422);
ROLLBACK TO before_retry;
\endif

-- Lose the read-only worker/response. Reload authoritative history and revision;
-- the read checkpoint is resumable both by explicit control and by the same claim.
SELECT updated_at AS read_rev,steps AS read_steps,steps#>'{0,result,assistant_execution}' AS saved_cp
FROM instance_plans WHERE id=fixture.id(422) \gset
SELECT fixture.check_bool(:'read_rev'::timestamptz=:'read_ack' AND :'read_ack'::timestamptz>:'initial_rev'
  AND :'saved_cp'::jsonb=:'read_cp'::jsonb,true,'acknowledged first checkpoint contains original nonempty history');
SAVEPOINT read_interruption;
SELECT fixture.action(423,'{}',2,420);
SELECT fixture.outcome(fixture.cmd(423,'start',422,2,420),'start_requested',422);
SELECT fixture.check_bool((SELECT steps FROM instance_plans WHERE id=fixture.id(422))=:'read_steps'::jsonb,true,'manual resume retains read history');
ROLLBACK TO read_interruption;

SELECT fixture.check_bool(public.orphan_plan_claim_active(fixture.id(422),:'claim'),true,'same claim can resume');
SELECT rev AS retry_ack FROM fixture.turn_cas(:'read_rev',:'read_steps',:'saved_cp',:'started') rev \gset
SELECT steps AS retry_steps FROM instance_plans WHERE id=fixture.id(422) \gset
SELECT jsonb_set(:'saved_cp'::jsonb,'{state}','"running"') AS write_cp \gset
SELECT fixture.check_bool(count(*)=0,true,'lost worker cannot dispatch after retry took ownership')
FROM fixture.turn_cas(:'read_rev',:'read_steps',:'write_cp',:'started');
SELECT rev AS write_ack FROM fixture.turn_cas(:'retry_ack',:'retry_steps',:'write_cp',:'started') rev \gset
SELECT fixture.check_bool(count(*)=0,true,'duplicate pre-write CAS returns no dispatch acknowledgement')
FROM fixture.turn_cas(:'retry_ack',:'retry_steps',:'write_cp',:'started');
SELECT steps AS outgoing, updated_at AS outgoing_rev FROM instance_plans WHERE id=fixture.id(422) \gset
SELECT fixture.check_bool(:'outgoing_rev'::timestamptz=:'write_ack' AND :'write_ack'::timestamptz>:'retry_ack'
  AND :'outgoing'::jsonb#>'{0,result,assistant_execution}'=:'write_cp'::jsonb,true,'outgoing write fenced by running checkpoint');

-- A new Ask interrupts the owner; running with nonempty history is NOT exhausted.
\if :{?test_read_handoff}
SELECT fixture.check_bool(public.defer_orphan_read(fixture.id(422),:'claim','a',60000),false,'never defer running');
SAVEPOINT uncertain;
UPDATE instance_plans SET status='paused' WHERE id=fixture.id(422);
SELECT fixture.check_bool(completion_reason='reconciliation_required',true,'running pause reason') FROM instance_plans WHERE id=fixture.id(422);
ROLLBACK TO uncertain;
\endif
SELECT fixture.action(424,'{}',2,420);
SELECT fixture.outcome(fixture.cmd(424,'start',422,2,420),'busy');
SELECT fixture.check_bool((SELECT status='paused' AND completion_reason='interrupted' AND steps=:'outgoing'::jsonb
  FROM instance_plans WHERE id=fixture.id(422)),true,'control denied without erasing uncertain write');
ROLLBACK;
\echo Local orphan read recovery, pre-write CAS and interrupted write fence passed.
