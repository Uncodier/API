# Assistant response lifecycle

> [AA-1.0 — Shared autonomy contract](AGENT_AUTONOMY_CONTRACT.md) specifies the target continuation and recovery model. This page describes the existing lifecycle.

`POST /api/robots/instance/assistant` persists the user action before starting
the workflow. It passes that server-created log ID into the workflow so the
same turn is not inserted a second time. A verified interactive direct Ask
requires a nonblank `request_id` (at most 200 characters), including at the
`/connector` entry. Assign one per deliberate send, not one per delivery.
Unkeyed legacy service or node callers have no cross-HTTP replay guarantee and
do not gain private direct execution. Identical text with a fresh ID is new work.

After authorization, the server derives the user-action UUID from the tenant,
actor, caller class, instance and opaque request ID. A first send without an
instance ID also derives the session UUID, so concurrent copies cannot create
independent sessions. The existing writer inserts the action and a SHA-256 of
the validated execution inputs. Only the successful inserter calls `start()`.
After a unique violation, a fresh scoped lookup must confirm that exact action;
the replay check never searches by time or text, updates the row or starts work.
Current auth, visibility, credits and normal admission gates still apply.

- Matching retries get HTTP `202` JSON: `code: ASSISTANT_REQUEST_RECORDED`,
  `replayed: true`, `instance_id`, `user_log_id` and `action_status`. This is
  evidence of admission, **not** a workflow result or proof a run started.
- Changed content for a retained ID returns `409 ASSISTANT_REQUEST_CONFLICT`.
  Unavailable confirmation or an erased winner returns no new action/start. A
  first-send collision checks the existing parent’s current access and waits
  briefly for its action; a crashed creator’s empty session is not adopted.
- Insert and workflow start are not one transaction. A lost acknowledgement
  or crash can leave a recorded turn without a running workflow. Do not retry
  `start()`, mark the instance failed, or submit a fresh ID to recover it;
  reconcile the original action and run first.

Retained logs need no new column or index. Erasure-safe reservations and browser
protection of `details.ask_request_sha256` require the Nov 23 receipt migration,
applied to shared Makinari at 05:52 UTC. It records only the action UUID beyond
deletion. On targets without it, dedupe is limited to retained, unmodified action
rows. There is no third migration. Drain old API writers and in-flight
requests before rollout; historical correlation-only rows are not backfilled.

The first successful inserter's response is SSE with `X-Assistant-Stream-Version: 1` and
`X-Workflow-Run-Id`. Events contain `type`, `run_id`, `instance_id`, and the original `user_log_id`:

- `accepted`: `success: true`, `user_log_id`. The user action is saved and the
  workflow has started. This is **not** completion.
- `completed`: normally contains the workflow result. A failed run whose exact
  trusted action is already completed can confirm **only the conversation status**,
  not a historical answer or an external effect.
- `paused` and `continuing`: the conversation is paused or still running;
  neither event is successful completion of the requested work.
- `unconfirmed`: the run failed or its checkpoint is uncertain and the server
  cannot establish a terminal result for this action. Observe the original
  action; do not resubmit it or present the SDK failure as a task failure.
- `error`: still used for explicit controls (including cancellation and credit
  exhaustion), transport timeouts and other non-success outcomes.

Completed/failed user-log checkpoints preserve the request ID. A paused plan
is marked `paused` rather than left `running`. Background continuations retain
the original user-log ID for their terminal checkpoint and report
`ASSISTANT_WORKFLOW_CONTINUING`, not a fabricated successful answer.

Private Ask requires the `20261126010000_connector_ask_turn_context.sql`
migration before deploying the matching API. The authorized context lookup
retries once on transient connection, gateway or lock failures. It never
retries a tool call. If verification still fails (including a missing RPC),
the [limited, tool-free preflight reply](./ASSISTANT_FAILURE_RECOVERY.md#when-the-initial-private-history-check-fails)
can explain missing information without reading private sources. Outside those
cases the owned action pauses and SSE reports `ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE`.
Do not restart it in a background generation without its private context.

For workflow-only requests the API observes the workflow status and reads its return value on completion.
It does not return the unused `run.readable`: this workflow writes its output
to `instance_logs`, not to `getWritable()`. Consumers must handle terminal
events, disconnected streams, and EOF without a terminal event rather than
treating SSE headers as successful execution. Keepalive comments are not
completion either.

The connection has a bounded lifetime (750 seconds). Disconnecting stops
status polling but does not cancel durable work. A timeout/unavailable status
does **not** prove the workflow failed. Clients can check the original session
without starting a new turn. Unknown startup outcomes return a JSON
`503 ASSISTANT_START_UNCONFIRMED` without changing another run’s lifecycle.

The browser application in the sibling `market-fit` repository has a matching
SSE consumer and sends assistant requests through its authenticated same-origin
proxy. Deploy both repositories together. Existing runs are not automatically
restarted, and older clients that discard SSE data will not show these errors.

## Checkpoint continuation (local AA-1.0 implementation)

Ask, Gear and eligible single-output nodes in `runAssistantWorkflow` do not
start another workflow on turn 20. A newly acknowledged checkpoint carries
its exact revision to the next durable begin; a competing lease, changed
revision, cancellation or failed write does not grant another model call.
Each begin issues a new `turnId`. Initial dispatch requires a one-use CAS;
retry ordinals use separate permits. Observations rotate the storage revision,
not the turn identity. Closing or recovering A cannot clear B's evidence.
The reader still accepts older `saved` step receipts. Redelivery of old
`continuing` events is not a new admission.

The winning authenticated direct Ask also starts the same workflow on standby,
with only the scope and a physical deadline. During live execution each ordinary
tool batch closes before another one opens. At disconnect or the transport
cutoff, a clean acknowledged batch can release to the waiting workflow via
`requestHandoff`. A wake is a hint; a durable timer covers a lost signal. Only
the current instance owner with a valid site and payer can consume the marker.
It is not a respawn. A live resource grant, private answer, pending dispatch,
uncertain effect or editor binding is never transferred. A disconnect revokes
live delegation; there is no permission to repeat an interrupted operation.

For owned direct conversations the provider-only view omits earlier duplicate
successful catalog batches with identical arguments and responses. It does
not remove failed reads, business receipts, changes to schemas/permissions or
user messages from the checkpoint. This is not a general transcript archive.

## Bound canvas continuation

New executions save an `assistant_recovery` checkpoint on their trusted
`user_action`. It preserves the original node ID, context string, tool overrides,
selected instructions, message transcript/tool receipts, and response-node IDs.
The snapshot fingerprints the node and its Content/context references, including
an implicit parent. Moving UI coordinates does not invalidate it; changing
content, references, destinations, or deleting/moving a referenced node does.

Node execution is split into bounded chunks. A tool call at the end of a chunk
is not completion: the next chunk receives the same transcript and response node,
not a fresh generic assistant or a new response child. Partial parallel fan-out
cannot be replayed safely and is paused instead of duplicated.

Both workflow and cron recovery must claim this checkpoint for the original
user action. They cannot infer work from the latest tool log. Recovery refuses
missing/unbound checkpoints, stopped/cancelled/completed/failed/paused or superseded
actions, changed node context, concurrent owners, and in-flight node/plan work.
Ordinary in-flight conversations may resume using the
[15-minute heuristic](ASSISTANT_HEURISTIC_RECOVERY.md), without automatically
replaying a tool. An in-flight crash still has an uncertain outcome. Revision
compare-and-set and generation fencing prevent stale executions from resuming
after another owner claims recovery. The maximum of five background restarts is
per action, not reset when the cron lookback window expires.

A known conversational turn alongside a requirement plan may recover in
conversation-only mode. It can read status and finish the user's answer without
resuming the plan or releasing its holds. Only that user action is completed;
the response reports `conversation_completed` and `managed_work_resumed: false`.

Before each model chunk and tool invocation the active action and fingerprint are
checked again. `publish` arguments are bound to persisted Content output URLs and
saved social destinations at the tool execution boundary; a video cannot be
replaced by its reference images or all instance assets. Model-authored captions
and explicit TikTok options remain configurable. Blog-only nodes cannot add a
social destination. Missing/unsafe Content fails closed.

The active window is JSON-only and limited to 2 MiB of messages, without inline
data URIs. A closed, privacy-projected batch can move into the action-scoped
archive in the same transaction as the checkpoint. Preserve the user inputs,
last complete batch and any outstanding restrictions. Oversized indivisible
or nonserializable context pauses rather than dropping receipts.
Execution configuration retains its separate 512 KiB limit; the snapshot reserves
another 64 KiB for recovery metadata and fits within the existing 4 MiB action reader.
These are safety checks, not an atomic transaction across external providers:
already-started external requests cannot be undone by a later cancellation.
No historical rows or respawn counters are reset on rollout. Eligible running
conversations in the cron discovery window can resume automatically.
The AA candidate requires the [storage and billing migrations](AGENT_AUTONOMY_ROLLOUT.md)
before its new writers. Do not mix old writers with active segmented turns.

New offline suites cover `node-recovery-workflow`, `recovery-turn-guard`,
`publish-node-binding`, `bound-recovery`, `bound-respawn`,
`assistant-node-continuation`, and `assistant-recovery*`. They run with `npm test
-- --runInBand <test-paths>` and mock all model/provider/database effects.

Offline regression coverage: `ask-http-postgres.test.ts` (socket-only PostgreSQL, mocked workflow/authorization), `route-lifecycle.test.ts`, `response-stream.test.ts`,
`user-message-log.test.ts`, and `plan-exhaustion.test.ts` under
`src/app/api/robots/instance/assistant/__tests__`, included in `npm run test:harness`.