# Ordinary workflow turn continuation

> [AA-1.0 — Shared autonomy contract](AGENT_AUTONOMY_CONTRACT.md) adopts checkpoint-driven continuation without replacing this workflow's reporting and recovery semantics.

**Rollout status: local implementation, not a database or application deployment.** This applies to materialized ordinary workflow runs. Robots Ask and the orphan scheduler retain their own checkpoints. Channel pre-response and connector runs retain their separate execution and authorization paths.

The HTTP caller receives an admission receipt, not a terminal business result. The durable workflow carries the plan ID and public status, not a transcript, tool credentials or a database claim token. Each worker invocation claims the run, reloads its scoped plan revision and executes at most one model turn. Only a confirmed `checkpointed` result schedules the next invocation. There is no turn limit per step or per plan. A genuine new model message (or a tool-call batch and its correlated replies) is required; previous prose, a host reminder or a provider rejection is not progress.

## What survives an interruption

| Private state | Recovery |
| --- | --- |
| `ready` | Restore the exact transcript, tool execution receipts and bound workspace for this step/attempt. A claim/version comparison must succeed before the next turn. |
| `running` | Dispatch may have happened. A new claim **cannot** start another turn or settle an earlier owner's work. Reconcile external effects; never erase this row just to resume. |
| `reported` | An accepted `plan_result` is already durable. Apply its projection to the matching public step or verify that it was applied, without a new inference. Only then clear the record. |
| No journal for an already `in_progress` legacy step | No evidence of a safe starting point. Do not reconstruct a prompt and restart it. |

The public plan can show `paused` while the run ledger retains `in_progress` for an unresolved in-flight turn. This is intentional: marking it `pending` would advertise an uncertain operation for retry. A lost database acknowledgement is not proof of failure or permission to compensate. Verified operational stops with a safe `ready` checkpoint retain a private stop intent: automatic pickups cannot override it, even after a lost pause acknowledgement. The explicit, authorized resume endpoint can reopen only the matching witnessed pause revision. A worker that died after publishing a safe pause must lose its lease before this recovery. Editing a public reason or step JSON is not authorization to reopen an unknown operation. After a hard process kill an active sandbox may need operator cleanup; never stop another owner's sandbox.

## Context and storage

Long Ask and ordinary workflow steps send a **provider-only** view sized against the known model capacity (or the pinned customer model's limits). Keep the objective/instructions and whole recent call/reply groups. Omission markers are not receipts or evidence of delivery. The durable transcript and native receipts remain intact for validation and continuation. If even mandatory input cannot fit, report a context stop; do not mark an unseen operation completed or repeatedly attempt the same oversized request. An unknown model capacity is not a made-up turn limit.

Ordinary workflow transcripts are encrypted with AES-256-GCM using a domain-separated key derived from the existing server-only `ENCRYPTION_KEY` (at least 32 bytes). Authentication binds the ciphertext to plan, step, definition/attempt binding, phase and version. Only service RPCs under the current tenant/instance/actor/claim can access the private row. The storage guard is **32 MiB of ciphertext per open run**, not a work-turn quota. A failed save, key rotation without access to the old key, or unverifiable acknowledgement stops rather than silently dropping receipts. Do not expose `workflow_turn_private` in PostgREST.

## Deployment and checks

1. Check pending migrations and stop/drain old ordinary workflow **writers** before enabling the new ones. Older deployments do not understand the journal. Never start a duplicate run to migrate an active one. Existing paused/uncertain work is not automatically backfilled or resumed.
2. Install the matching forward-only `20261218010300_workflow_turn_checkpoints.sql` from the API/canonical `makinari-db-scheme` migration trees once, with the workflow run lease schema already installed. Verify private ACLs and that the server encryption key is configured consistently across worker instances.
3. Deploy the matching API/durable worker and web clients; an accepted or queued test run is **not a passed test**. Inspect its actual terminal state in the run history.
4. Offline regressions: `npm run test:assistant-runtime`, `npm run test:harness`, `npm run typecheck`. The first also exercises the checkpoint migration against disposable local PostgreSQL (PGlite). Before production use, rehearse on a disposable target with approval: interrupt after an acknowledged turn, after an external dispatch, after a terminal report, and before/after public pause publication. Only the first may continue work automatically; an accepted terminal report must never repeat its effects.