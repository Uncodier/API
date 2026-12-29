# Assistant failure recovery

Interactive assistant turns have two separate recovery policies. Neither requires another user message or a new HTTP submission. A successfully recorded Workflow step is not repeated just because a later step failed. Neither policy promises exactly-once execution by an external provider.

## 1. Retry safe provider rejections for five minutes

For a recognized transient model admission rejection, `processInteractiveAssistantTurn` schedules up to eight silent retries at **5, 15, 30, 60, 120, 180, 240 and 300 seconds** from the first rejection. The action stays running. Missed slots are skipped; valid longer `Retry-After` deadlines win even beyond five minutes. If the last admission is still rejected, the action pauses with `provider_unavailable`, not another contextual inference. Success clears the window at the checkpoint. This is not a work-turn quota. A transient initial binding read retains its single retry. OpenRouter's local admission backoff is separate.

An HTTP 402 remains a funding stop unless OpenRouter explicitly marks a temporary `openrouter_in_flight_budget` reservation with a valid `Retry-After` and no evidence of acceptance. No funding, model or credential fallback is implied.

Each settled rejection must write a single-use permit on the owned in-flight checkpoint before throwing a Workflow `RetryableError`. The next invocation must consume that permit for **the same original step ID, action, generation and retry ordinal** before running the core. Only the immediately preceding consumed provider permit can be renewed, preserving the first rejection timestamp. Every invocation repeats authorization checks.

No permit is written after an attempted tool in that invocation, for node or multi-output writes, after possible inference acceptance, or when evidence is missing. A redelivery after process death has no implicit permit: the SDK attempt number alone is not evidence that a previous worker cannot still commit an effect. For customer-funded models, each permitted dispatch uses a key derived from the original step ID and ordinal; definitively rejected receipts stay closed. Cancellation, a replacement user action, an active competing claim and an unconfirmed permit prevent redispatch.

If the permit committed but Workflow lost the retry event, redelivery may arrive **before** the saved deadline. A matching unspent permit is then reported as waiting, not unavailable. The workflow sleeps until that deadline and dispatches only if the same scoped permit can still be consumed. This delivery neither resets the window nor spends the contextual recovery budget.

## 2. Make one new decision from the saved context

If the step retry cannot resolve a **settled** interruption, or literal replay is inappropriate, `recoverSettledTurnStep` reconciles the trusted action in the same run. It persists a one-use recovery budget and the original projected transcript, continuation and action-local observations before starting the next inference. It does not start a second assistant, send a synthetic user message or call a tool to reconstruct its output.

- Completed, checkpointed tool-call IDs and tool replies are reused. For an interruption inside a step, the newest eight bounded, redacted observations may be all that survived. A summary, thrown exception or missing acknowledgement is not a successful receipt.
- A native call that *returns* an unconfirmed effect (for example `TOOL_OUTCOME_UNKNOWN`) remains uncertain even though it did not throw. This is recorded before truncation and preserved across checkpoints and stale takeovers. Recovery must not issue another write to reconstruct the result.
- An ordinary Ask that *could* use connectors is no longer excluded for that reason alone. It keeps the same prompt agent and admission, not a fresh grant. Private data deliberately excluded from the checkpoint is not recovered from shared history.
- A node/fan-out, uncertain effect, or omitted private operation can receive an **evidence-only** response. This inference has no tools, private data lookup, node writer or plan execution. Its input is the checkpoint's text and tool receipts; PDF-page and other media references become explicit unavailable markers, not fresh reads. Reporting what is known does not mark the original operation successful.
- `Retry-After` (seconds or HTTP date, up to 24h) is respected. A valid future deadline is persisted before waiting. Invalid/excessive waits are not shortened. Ownership is checked again when the workflow wakes. Cancellation and replacement actions are never revived.
- Known funding, access and billing/receipt failures are distinct from recoverable interruptions. Exhaustion results in a persisted pause with a specific reason. The UI must not ask for a manual retry or present a continuing or paused turn as completed work. An unreadable status remains unconfirmed, not a fabricated terminal result.

## When the initial private-history check fails

For a fresh signed-in live Ask with no explicitly linked Record or selected account, a prior private answer is optional evidence. Its absence or failed verification does not disable independent native work. The host withholds that answer and its provider authority. An explicitly requested private continuation must still revalidate the same source before use. The tool-free fallback below applies to non-live and source-bound preflights, not the clean live view.

If the provider transiently rejects the detached explanation, the same schedule applies **only to that explanation**. The permit pins the tool-free restriction even if private access later recovers. No new private lookup or replay of the original task is authorized.

An unavailable **initial private-history lookup** on interactive Ask is handled by the assistant, not by pausing the conversation. It gets one text-only response with the current submitted question, a description of the limitation, and no tools, assets, system-prompt history or private answers. When the immediately preceding completed action by the same user has a matched Records batch receipt showing that every insert failed category validation, only the count and whether the category was supplied solely at batch level are included. Missing or partial evidence is not a diagnosis. The agent can explain a confirmed failure, answer an independent question, or ask for missing information in the user's language. Completing this reply does not execute the original operation. Loss of authorization during an actual private read, dispatch or publication still fails closed.

## Persistence, stale workers and deployment

The tool-free preflight explanation normally requires the first freshly admitted turn with a single user message. One later case is safe: the only call in a live direct Ask was `tools.call(instance_history)` and its matching router receipt confirms `INVALID_TOOL_ARGUMENTS`, `fix_arguments`, `executed: false` and `effectStarted: false`. If private follow-up verification is unavailable, the assistant can answer from the submitted question and the fixed fact that the lookup did not execute. The call, receipt and any prior prose are excluded from that inference; the original checkpoint is retained and the reply appended. This does not grant access to history. If verification succeeds, the normal conversation can describe the schema and issue a corrected call within its existing turn budget.

Earlier operations, ambiguous or unmatched receipts, and resumed or settled turns do not qualify for this exception. A private-history failure then pauses the action before replacing its checkpoint, without replaying the tool or completing the operation.

The model and a tool are never replayed to retry a checkpoint write. Ambiguous writes are read back against the original scoped revision; the identical write may be resent once. A confirmed rejected checkpoint pauses the owned user action and retains its previous evidence. The [stale-worker watchdog](./ASSISTANT_HEURISTIC_RECOVERY.md) is separate: it must not claim a sleeping live worker or acquire private interactive authority.

A failed Vercel run is an operational signal, not proof of a failed user request. While the stream is open, the API consults only the status and pause reason of the exact, scoped trusted action. If it cannot confirm a terminal outcome it sends `unconfirmed`, not an invitation to resend. A replayed first message that is already paused links to its original conversation only after the authenticated client verifies the receipt.

Plan/requirement runners keep their own execution boundaries; enabling the native retry on their multi-effect steps is not part of this policy. The old `processAssistantTurn` wrapper and its tests retain legacy semantics. Existing running Workflow deployments may still use their original code.

Apply the forward Supabase migrations for interrupted/stalled pauses before deploying the API and chat client. Do not reset running actions or clear leases to trigger recovery. `npm run test:assistant-runtime` covers admission, both recovery attempts, cancellation, ambiguous results, compiler boundaries and storage fences without a live model provider.