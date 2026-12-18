# Workflow checkpoint schema rollout — December 18, 2026

`20261218010300_workflow_turn_checkpoints.sql` was installed on shared Makinari
at 21:11 UTC after a rolled-back rehearsal. A fresh connection verified the
source SHA-256 (`4414b110366301b0bdc433ac3c50280e919ce181f8fc898faed865886b76adc1`),
private table RLS and service-only RPC grants. The Data API denied an anonymous
resume request. No production plan was run, resumed or modified.

The earlier local filename conflicted with the web POS migration. Only the
unapplied filename changed; the SQL did not. Other environments must check
their own migration history and catalog before applying this release.

The new workflow writers are **not** part of this schema release. Verify the
worker encryption configuration, drain old writers and rehearse interruption
recovery before activating them. The separate standalone assistant cancellation
RPC was not installed; do not treat a dispatch marker as evidence of settlement.

Offline SQL regression: `node --test supabase/tests/workflow-turn-checkpoints.test.mjs`.