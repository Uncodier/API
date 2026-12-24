# Assistant production controls

The API reads `ASSISTANT_LIVE_FEATURES=handoff,pending,enrollment,revision` only in Vercel production. Other environments default off. Offline tests use independent rehearsal settings. Changing the production list requires a new deployment. The operator requested activation before independent RA-18 cost and quality evidence was available. This is not a benchmark pass or a spending guarantee.

- `handoff`: the scheduler still owns first admission. Each subsequent step needs a newer persisted checkpoint, a fresh SQL ownership permit and current billing, capacity and control checks. A lost acknowledgement must not be replayed. No new work is inferred from a running status.
- `pending`: enable the database producer only after the authenticated receiver is live. The singleton in `assistant_queue_private.rehearsal` is the existing producer switch. Delete that singleton to stop signals before disabling the receiver. Never delete queue rows. Keep the FIFO sweep enabled.
- `enrollment`: notify only durable plan IDs after creator completion. Keep orphan recovery and exclusive claims.
- `revision`: verify only an explicitly delegated current revision. No consent is created by deployment. No access to contents or edits.

For rollback stop new admissions, drain active workflows, reconcile uncertain payments and deliveries, then remove the affected entries and redeploy. Keep compatible readers, receipts, the current schema and cron recovery. Never restart a customer task to validate a release. Confirm production status, scheduler observations and the affected task's own journal separately.
