# Assistant interrupted-turn continuation

The respawn cron is a fallback for an abandoned conversation. It does not own
either retry in the original Workflow run. When it can safely start a new run,
it resumes the **agent**, not a stored tool call. This is not an exactly-once
execution guarantee.

## While the original run owns the turn

- **Native step retry:** one redelivery of the same step may invoke the turn
  again only for a confirmed pre-effect rejection, with a durable, single-use
  permit for that step ID and the same action/generation. The second attempt
  consumes the permit before rebuilding tools or calling the model. A queue
  redelivery is not proof of a rejection or of the first worker's death. A
  second delivery without a usable permit therefore returns **unconfirmed**:
  it neither runs the original inputs nor starts an immediate contextual
  inference. Workflow counts starts of a step, including starts while its state
  is still `running`. Neither that count, an empty observation list, nor the
  absence of a permit proves that the first worker cannot still finish. If the
  entire run was lost, the stale check below is the fallback.
- **Contextual continuation:** after a settled interruption the owner may make
  one new model decision using the saved pre-turn messages and bounded,
  projected observations. `settledTurnPending` means the handoff is prepared,
  not that a turn completed. `settledRecovery` persists beyond the next begin
  and successful save: neither the in-process loop nor a new generation gets
  a new contextual retry budget. An evidence-only turn reports what is known;
  it has no tools and cannot certify the interrupted operation succeeded.
- A scheduled `retryNotBefore` is not a stall. Neither a new run nor the stale
  pause transaction may preempt these retries while they sleep. For an
  in-flight turn or a same-run-only handoff, the watchdog waits for **15 minutes
  after the later of the deadline and last activity** before acting. This grace
  is for the watchdog only: the owner need not wait 15 minutes to use a permit
  or begin a confirmed handoff.

## Policy

- Ordinary completed checkpoints (including a later completed public `context`
  turn) retain the existing 3-minute inactivity threshold.
- In-flight turns require **15 minutes without activity**, checked again when
  claiming recovery. The threshold exceeds the 800-second assistant HTTP budget
  plus a margin; it is not proof that all external operations have stopped.
  Generated Workflow configuration asks for the platform maximum, so the
  explicit 300-second configuration alone is not used as a hard guarantee.
- Every minute, cron scans recent activity (30 minutes) and up to 200 trusted
  running actions with an in-flight or settled-recovery checkpoint. The 24-hour
  discovery window includes action creation, the scheduled deadline, **or the
  last checkpoint activity**. A long wait does not age the action out if the
  owner wakes, clears the deadline and dies before logging. Leased actions and
  retries still within their deadline/grace are filtered before the 200-row
  limit. These are bounded candidate scans, not a historical backfill or a
  guarantee of delivery.
- Up to **five respawns per action** and **five per instance in the 30-minute
  lookback window** are allowed. The two-minute cooldown remains. Cancellation, superseding
  user input, changed node bindings, ambiguous workflow admission, and work
  owned by another workflow/requirement remain protected.
- This heuristic applies to ordinary assistant conversations. Plan execution
  and in-flight canvas nodes are not restarted this way: their output writers
  need separate ownership fencing. Existing complete-checkpoint node recovery
  still requires its original response-node continuation. Legacy snapshots with
  an active plan are skipped because they cannot identify the execution phase.
- A requirement-linked plan no longer blocks recovery of a known, non-node
  conversational turn (`inFlightKind: turn`). Such claims persist
  `conversationOnly: true` and recheck the scoped plan before taking ownership.
  Actual workflow/template runs, plan execution, and ambiguous legacy phases
  remain excluded.

## Closing conversations while managed work remains blocked

Conversation-only recovery exposes just `conversation_status`, a new read-only
tool bound to the trusted instance/site. It reads current plan statuses and their
linked requirement statuses/holds; it cannot accept arbitrary IDs, SQL, actions,
or routed tools. Custom tools, sandbox, sending, plan writes and activation tools
are not available. This is an execution boundary, not just a prompt instruction.

The assistant can explain the verified blocker and finish its response without
executing the pending plan. The workflow marks only the trusted user action as
completed and returns `execution_status: conversation_completed` with
`managed_work_resumed: false`. It skips automatic plan lookup/dispatch even if
the requirement linkage is missing from prepared context. Requirements, plans,
backlogs, holds and their budgets are unchanged.

The restriction survives saved turns and subsequent respawns. Cancellation,
generation fencing, inactivity checks and the five-recovery cap still apply.
A successful conversation answer is **not** successful completion of the managed
task. If the model cannot finish within its budgets, existing pause/exhaustion
handling remains; this change does not guarantee that every conversation finishes.

## Evidence and ownership

Before the model turn, the original messages and start/activity timestamps are
persisted. Before and after each sequential tool, a bounded, redacted observation
is saved on the same trusted action. The latest eight observations retain the
tool name, arguments, outcome (`unknown`, `returned`, or `threw`), and result
summary. A return is not necessarily business success; an exception does not
prove that the provider rejected the operation.
Streaming log checkpoints also persist an activity timestamp; updates to an
existing log count as activity, not just newly inserted rows.
If saving an observation fails after an effect, the executor propagates the
recovery error rather than fabricating a failed tool reply or retrying that tool.
The uncertain observation remains available to the next heuristic continuation.

For an in-flight takeover, the claim independently checks inactivity using the
action timestamps and latest scoped logs. Cron pins the revision it observed:
if the original owner has since saved or started a new turn, the stale decision
cannot be applied to that new checkpoint. The status/revision compare-and-swap
acquires a new generation. Old generations cannot start further guarded tools,
overwrite the checkpoint, or finish/fail the newly resumed action. A request
already accepted by an external provider cannot be undone by this fence.

The resumed model receives the preserved transcript and a separate context
section with the observations and up to five recent legacy tool logs. The section
explicitly treats log/argument/result text as untrusted evidence, not instructions.
It tells the agent to inspect current state, decide whether repeating the last
operation is necessary, and continue without asking for confirmation merely
because execution was interrupted. No successful tool reply is invented and no
tool is automatically replayed by the recovery service.
Interrupted-operation context survives subsequent turn checkpoints and is
merged (within its byte cap) on another interrupted recovery, so an unresolved
effect is not forgotten merely because the agent completed a later read.

Old snapshots without new timestamp/evidence fields remain readable. The claim
uses the trusted action creation time and scoped logs as fallback; if a first
turn has no transcript, its original trusted message supplies the starting intent.

## Limits

The active message window holds up to **2 MiB** of UTF-8 JSON (previously 512 KiB).
Tool receipts remain complete, without truncation. Execution configuration keeps
its separate 512 KiB cap, with 64 KiB of snapshot metadata headroom; the existing
4 MiB action reader can read the entire supported snapshot. Neither limit change
resets persisted counters or releases requirement/plan holds. An eligible action
that previously stopped at two respawns has three additional attempts after
deployment, while retaining its original history and monotonic generation.

This policy trades indefinite stalls for autonomous continuation. It does not
guarantee that the model will never duplicate an external effect. Provider-side
idempotency and operation-status checks are still necessary for strict duplicate
prevention (for example, payments or email sends). The local AA candidate
stores older closed batches separately and links them in recovery JSON. Its
[storage and billing dependencies](AGENT_AUTONOMY_ROLLOUT.md) must precede
new writers. The watchdog may not consume a live `requestHandoff` marker.

## When the watchdog pauses rather than respawns

A new run cannot inherit a private Ask catalog session or selected connector
from a recovery snapshot. If the original owner is gone and a standalone turn
needs that admission, the watchdog records a pause; it does not open a different
account or fall back to ordinary tools. It also pauses a stranded prepared
handoff, an interrupted contextual attempt still in flight, and an abandoned
evidence-only report instead of issuing yet another inference. A public
`context` marker alone is **not** reason to pause a completed checkpoint.

For a canvas node, a redelivery that finds the original turn still in flight is
not permission to run the node again. After 15 minutes of inactivity, the
watchdog can pause the **original user action only**. This also covers a lost
evidence-only handoff, report, or final pause. No response node needs to exist
for the initial crash. If the checkpoint already names a response, it must
still be a child of the original target in the same instance and site.

The action's admitted node ID, generation and current revision must match the
snapshot. Cron compares its saved fingerprint with the same canonical node and
direct-input fingerprint used by the executor (including the implicit parent).
One scoped database read returns those bounded inputs and their digest. The
pause transaction rechecks the digest under scoped locks so an edit between
fingerprinting and the write cannot be mistaken for the original inputs. A
non-running target, fresh target/response heartbeat, pending or cancelled response, changed graph,
busy node writer, superseding request, managed plan, lease or provider wait
prevents the pause. Inputs over 2 MiB, graphs over 64 direct links and targets
with more than 128 direct children are left untouched. The watchdog doesn't
rewrite the target, outputs, plan, saved evidence or queued work. The pause
releases the running-action gate; it does
not establish whether a provider completed an operation.

For legacy stalled standalone turns the **action's own** five respawns can
still exhaust recovery. An instance-wide rolling cap is not a terminal
failure. `pause_stalled_assistant_turn` locks the exact running action and
rechecks scope, phase, revision, supersession, leases, recent heartbeats,
provider deadline and managed ownership. The pause, reason and correlated
timeline notice commit together, preserving the request and receipts and
releasing the running-action gate. The notice does not prompt a resend, claim
success, or assert that an external effect failed. Node/plan work and
ambiguous dispatch leases are not taken over. Independently admitted direct
Gear turns use their own action heartbeat and tool-observation timestamps;
pausing one never sends a channel message or changes a sibling turn.

Apply [the updated stale pause RPC](../supabase/migrations/20261210021000_pause_stalled_assistant_recovery.sql)
after `20261203010000_pause_stalled_assistant_turn.sql` and **before deploying
the cron**. The five-argument signature remains available for non-node work and
cannot pause a node. The service-only node overload additionally requires the
node ID, generation, canonical fingerprint and database graph version. A missing
RPC or unconfirmed check does not fall back to the old signature or spawn a
workflow. Updating the code or running the offline tests does not deploy the
migration.

## Offline validation

Focused Jest coverage lives in `assistant-stale-recovery.test.ts`,
`assistant-recovery-context.test.ts`, `assistant-respawn-policy.test.ts`, the
assistant respawn cron route tests, and existing recovery/workflow regression
suites. Tests cover fresh/stale boundaries, legacy snapshots, evidence handling,
concurrent claims, stale writers, cancellation, node binding, redaction and the
real Workflow compiler boundary without provider calls. Run
`node --test src/app/api/cron/assistant-respawn/__tests__/stalled-pause.test.mjs`
for the in-memory PostgreSQL checks of the pause transaction, graph edit races,
streaming outputs and pending-work admission.