# Gear independent channel turns

> [AA-1.0 — Shared autonomy contract](AGENT_AUTONOMY_CONTRACT.md) preserves independent channel actions and separates execution from external delivery.

Local implementation checkpoint, 2026-11-30. Deployment and live channel
acceptance are separate gates; this change does not replay historical tasks.

## Failure mechanism

Gear previously reused the shared assistant's latest-action ownership rule.
Admitting a newer WhatsApp/email message made the earlier worker fail its next
model/tool/checkpoint guard. A status question could therefore interrupt a write
request after discovery but before its native tool call. Some early returns left
the older action marked running. A discovery result is not an operation receipt.

Separately, recovery started the generic assistant workflow, bypassing the Gear
wrapper responsible for sending the final answer back to the channel. Preserving
the phone/email in model context alone did not preserve final-result delivery.

`HOST_DISABLED` on provider discovery is not evidence that a returned native
tool is denied. This repair does not enable connectors or broaden their grants.

## Ownership contract

- New registered channel messages carry an exact trusted action ID and the
  server admission marker `gear_independent_turn`. Email no longer rediscovers
  an action by matching text.
- New action IDs are derived from the authenticated provider event identity,
  with separate channel namespaces. Repeated text in distinct events remains
  independent; retrying the same event cannot insert another action. A service-only
  ingress receipt binds the event to its payload and actor, then to its resolved
  project and admitted action. A single attempt owns preparation. A handled failure
  before `start()` releases that attempt for retry; completed media preparation is
  reused. An unconfirmed media operation is never repeated or treated as evidence.
  Admission of the action and recording its ID share a database transaction.
- The receipt moves to `dispatching` before calling `start()`. After invocation,
  a lost acknowledgement cannot reopen preparation. `completed` records that
  ingress finished, not that the user's business task finished. Concurrent owners,
  changes of scope, and historical actions without this receipt cannot trigger a
  second start. A dead owner is not reclaimed by timeout: a hard crash or ambiguous
  dispatch still requires reconciliation. Historical random-ID actions are not
  retroactively deduplicated.
- Independence requires both the marker and the protected recovery execution
  identity `agentType: gear`, `executionMode: direct`. A metadata flag alone
  cannot change ownership on another assistant host.
- Actions retain the conversation instance/history, but have independent status,
  checkpoints, tool observations, recovery generations and final deliveries.
  A newer message is not cancellation. Explicit stop/cancellation and tenant,
  actor, lease, generation and revision checks remain enforced.
- Direct turns do not automatically execute an unrelated active instance plan.
  Channel admission does not reopen/reset a requirement merely because a message
  arrived. Managed work keeps its own authorization and scheduling boundaries.
- A follow-up status question must not repeat a pending mutation from history.
  Independent workflow ownership is not a database transaction protocol for two
  distinct requests that modify the same business object; native tool safeguards
  continue to apply.

## Recovery and delivery

### WhatsApp attachments and immutable mention text

Admission saves the caption with stable attachment markers, not a provider URL
or a permanent claim that an attachment is pending. After upload/transcription,
the webhook updates only the scoped action's media metadata. It passes the
prepared message, including the current voice transcription or quoted context,
to the workflow under the same action ID. It never rewrites the mention-bound
`instance_logs.message`, even with the service role. Existing receipt ownership,
cancellation checks and conditional metadata writes still apply.

New media metadata references the exact uploaded asset per attachment index.
A later quote resolves the original message and validates its assets under the
same user, site, instance and WhatsApp message. Voice quotes carry a bounded
transcript excerpt as reference data, not a new instruction. Missing or
unverifiable media is not replaced with the most recent image. Ingress does not
look up unresolved sibling uploads to decorate the prompt for every new turn.
Historical pending markers are not evidence that an upload is still processing.
An unquoted request that depends on an ambiguous attachment should ask for the
exact quote or a fresh attachment, not replay a business operation. This application
repair requires no new migration and does not replay previously failed messages.

### Continuation delivery

Healthy Gear work now continues from the confirmed revision in the same
workflow, with no turn-count restart. Each new model step still requires
the current generation, an active action and a successful in-flight CAS.
An empty/recycled transcript or non-resumable output is not a new turn.
The [local AA candidate](AGENT_AUTONOMY_ROLLOUT.md) also fences the individual
turn across observation writes. Exact public searches share a debit only
within the same action, including after recovery. A different inbound message
does not reuse its sibling's receipt. A debit alone never confirms an answer.

Gear **recovery** uses a channel-aware workflow with the claimed original
arguments and generation. An original wrapper returning `continuing` sends no
partial answer; the terminal continuation owns delivery. Send guards check the
exact action, not the most recent message. Legacy unmarked actions retain their
old supersession behavior rather than being silently restarted.

Independent stale-turn recovery uses its own checkpoint activity and guarded
tool observations. A sibling's recent conversation activity is neither this
worker's heartbeat nor proof that its mutation completed. Recovery retains
uncertain effects as evidence; it does not automatically replay the tool.

The independent observer selects scalar candidate metadata, not transcripts or
tool payloads. It passes the observed revision to the recovery claim. The claim
reloads that action, checks its revision and age even between model turns, and
conditionally writes against the same revision. A checkpoint written before or
during the claim invalidates the old scan; the active worker keeps ownership.
Workflow-directed continuation from the current owner is not a cron takeover
and does not wait for the maintenance inactivity threshold.

Delivery outcomes remain distinct from execution outcomes. Provider acceptance
is not confirmed user receipt. Ambiguous or partial sends are not automatically
replayed through another provider. No exactly-once external delivery guarantee
is introduced.

## Verification and rollout

Tool discovery must expose JSON Schema, never an SDK/Zod validator instance.
The router converts search/describe schemas without executing the tool or
changing its native validation. Named `generate_audio` discovery prioritizes
that tool; broad discovery can still return mixed schemas safely. The offline
workflow-schema regression reproduces the production `.steps[0].toolResults[0].result.tools[8].parameters`
serialization failure using the installed Workflow serializer and verifies the
corrected mixed results round-trip. This test does not synthesize paid audio.
WebP admission and quoted-image regressions cover the format in the latest
failed webhook; the immutable-message SQL regression remains required.

Offline checks cover concurrent admitted messages, delayed attachments, native
tool execution after a newer action, cancellation, stale-generation denial,
action-specific recovery and WhatsApp/email final delivery. Workflow compiler
tests compile the three Gear entries in memory using the installed plugins;
they are not a production build or deployment.

Apply the forward-only [ingress receipt migration](../supabase/migrations/20261130200000_gear_ingress_receipts.sql)
through the approved database release process **before deploying** the new ingress.
It adds the restricted `gear_ingress_receipts` table and `admit_gear_ingress_action`
function; there is no fallback to the old reservation if the schema is missing.
Deploy ingress, shared recovery, cron and channel wrappers together. Verify in
an approved disposable channel that two overlapping requests each finish and
deliver their own result, including a forced safe continuation. Do not replay
the historical purchase merely because its action says running: reconcile the
business record and any uncertain effects first. Existing database admission,
credit, resource and managed-requirement locks remain authoritative.

The recovery observer is bounded to recent eligible actions; it is not an
unbounded queue drain. Missing or invalid activity/checkpoints, exhausted
recovery budgets and uncertain outstanding leases require reconciliation, not
an invented fresh execution. A site-wide credit exhaustion can still pause the
shared instance. Independent messages do not grant concurrent ownership of a
managed requirement, sandbox or shared business record.

Context preparation still reads shared requirement/file bindings. Conflicting
bindings can fail a turn before model execution; this repair does not bypass
that resource guard. If a worker disappears after pristine checkpoint admission
but before the first model guard, there is no timestamped turn transcript to
claim safely. That case remains an explicit operator-reconciliation boundary,
not a promise that every stranded task is automatically recoverable.