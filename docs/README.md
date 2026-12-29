# Internal Engineering Documentation

This directory contains internal engineering documentation. Customer-facing documentation belongs in `/src/content`.

Documents are ordered below by relevance and freshness. A dated checkpoint records the implementation at that date; current code and migrations remain authoritative.

## Implementation plans

- [Channel message admission](CHANNEL_MESSAGE_ADMISSION.md) — first Zavu adapter, neutral endpoint, callback compatibility and remaining provider migrations.

- [Cloud deliverables and requirement execution environments](CLOUD_FILES.md) — implemented cloud tools, private versioning/Git, requirement filters, no-sandbox routing, authenticated downloads and rollout prerequisites.

- [Assistant harness simplification plan — 2026-10-28](/Users/prado/Desktop/Proyectos/Uncodie/Code/API/docs/ASSISTANT_HARNESS_SIMPLIFICATION_PLAN_2026-10-28.md) — partially started locally: direct and plan-driven execution within `instance/assistant`, shared tools, broad steps and improvement cycles, workflow compatibility, requirement/70% fallback budgets, cloud files, on-demand environments and required Git evidence at work completion. Includes migration, acceptance criteria, pending decisions and verified baseline; not deployed functionality.
- [First local harness implementation increment — 2026-10-28](/Users/prado/Desktop/Proyectos/Uncodie/Code/API/docs/ASSISTANT_HARNESS_IMPLEMENTATION_2026-10-28.md) — direct-mode admission, explicit standalone step outcomes, bounded history projection, permission outage classification and versioned advisory workflow observations. Includes compatibility inventory, rollout limits and rollback caveats; F0–F6 are not complete.
- [Harness plan validation and consistency review — 2026-10-28](/Users/prado/Desktop/Proyectos/Uncodie/Code/API/docs/ASSISTANT_HARNESS_VALIDATION_2026-10-28.md) — normative companion: corrected design risks, root-work boundaries, improvement versus retry contracts, advisory reviews without quality-gate veto, pending product policies, engineering checks and 47 acceptance scenarios. Not evidence of implemented recovery or production readiness.

## Current architecture

- [Dynamic platform discovery](PLATFORM_DISCOVERY.md) — per-turn native map, read-only exploration, release artifact contract and offline verification.

- [First-party Supabase endpoint portability](SUPABASE_ENDPOINT_PORTABILITY.md) — stable API/Auth origin, independent hosted connector proof, separate Apps PostgREST modes and release gates.

- [Plan controls in Robots Ask](ROBOTS_PLAN_CONTROLS.md) — native start/resume, pause and cancel tools, opt-in standalone plan scheduling, execution ownership and rollout.

- [Gear independent channel turns](GEAR_INDEPENDENT_TURNS.md) — per-message ownership, shared context, continuation delivery, offline checks and deployment boundaries.

- [Requirement scheduler admission and stage history](REQUIREMENT_ADMISSION_AND_WORKSPACE_RECOVERY.md#diagnosing-a-slow-scheduler-tick) — bounded cron receipts, atomic claim timings, and failure interpretation.

- [Provider-direct Robots execution](CONNECTOR_PROVIDER_DIRECT.md) — shared discovery/dispatch, per-account policy, private delivery and rollout gates.
- [Private connector analytics datasets](CONNECTOR_ANALYTICS_DATASETS.md) — legacy scoped analytics and saved-result revocation, not the direct connector execution contract.
- [Connectors runtime and API](CONNECTORS.md) — per-account grants, category/skill discovery, pinned REST execution, local migrations and explicit live/deployment gates.
- [Finder selected-list persistence](FINDER_SELECTED_LISTS.md) — authenticated selected-only creation, atomic append, durable request receipts and worker rollout boundaries.

- [Canvas in Robots](CANVAS_ASSISTANT.md) — direct Assistant operations, request-bound discovery, interactive speech and verified revisions.

- [Assistant video analysis](VIDEO_ANALYSIS_TOOL.md) — configurable frame/audio intervals, transcription, resolution, iterative crop/temporal zoom, safe local extraction and runtime prerequisites.

- [Customer OpenRouter connections](OPENROUTER_CUSTOMER_CONNECTIONS.md) — private encrypted key connection, free catalog discovery, manual policies and forward migration; customer execution activation remains blocked pending full runtime coverage.
- [Customer OpenRouter completion validation](OPENROUTER_COMPLETION_VALIDATION.md) — automatic setup, consented image verification, immutable dispatch/plan/command references and continuation acceptance evidence.
- [Customer OpenRouter review repairs](OPENROUTER_REVIEW_REPAIRS.md) — supervisor authorization, complete plan pinning, audio caller compatibility, combined capability contracts and video receipt/concurrency recovery.
- [Customer OpenRouter HTTP routing](OPENROUTER_HTTP_ROUTING.md) — per-route authorization, signed trusted routing and server-to-server caller propagation.
- [Customer OpenRouter runtime coverage](OPENROUTER_RUNTIME_COVERAGE.md) — trusted routing, billing boundaries, durable propagation and explicit activation blockers.
- [Customer OpenRouter assistant routing](OPENROUTER_ASSISTANT_ROUTING.md) — admission, pinned recovery and requirement-cron scope, with full-activation limitations.
- [Customer OpenRouter media](OPENROUTER_CUSTOMER_MEDIA.md) — customer image/audio/embedding/video paths, durable attribution, preserved global media, and explicit budgeted verification gates.

- [OpenRouter image experiment and rollback](/Users/prado/Desktop/Proyectos/Uncodie/Code/API/docs/OPENROUTER_IMAGES.md) — Azure-only runtime restored; failed live evidence and mandatory successful-generation gate for any future customer OpenRouter image integration.

- [Price-list batch creation and editing](PRICE_LIST_BATCH.md) — owner/admin-scoped administrative tools, list/item prices, previews, limits and partial-failure recovery; direct HTTP remains read-only.

- [Zavu channel activation](./ZAVU_CHANNEL_ACTIVATION.md) — automatic setup activation, scoped recovery, retry semantics, provider fees, and rollout boundaries.

- [Assistant workspace tools — 2026-10-28](/Users/prado/Desktop/Proyectos/Uncodie/Code/API/docs/ASSISTANT_WORKSPACE_TOOLS_2026-10-28.md) — fixes missing filesystem tools in ordinary assistant turns: lazy private workspaces, isolated saved-snapshot inspection of managed work, scoped resource leases and billing. Requires the accompanying migration and deployment; no live execution implied.

Read these first when changing the code-agent harness:

- [Requirement agent harness](./REQUIREMENT_AGENT_HARNESS.md) — replacement executor for the existing requirement cron, continuous sessions, optional tools, migration and rollout requirements. Not deployed by this change.

- [Existing-requirement E2E verification](/Users/prado/Desktop/Proyectos/Uncodie/Code/API/docs/HARNESS_REQUIREMENT_E2E.md) — read-only command-to-session liveness, realistic app-change acceptance and strict separation of request reception from execution and delivery.

- [Live existing-app E2E](/Users/prado/Desktop/Proyectos/Uncodie/Code/API/docs/HARNESS_LIVE_E2E.md) — opt-in real authenticated assistant, cron, model/tool execution and independent Chromium/source acceptance for three isolated app changes.

- [Existing-app branch continuity](/Users/prado/Desktop/Proyectos/Uncodie/Code/API/docs/HARNESS_EXISTING_APP_BRANCH_RECOVERY.md) — recover encoded historical work branches rather than mistaking a scaffold or checkpoint for the customer's existing app; offline regression and live-repair boundaries.

- [Technical verification escalation — 2026-10-01](./HARNESS_TECHNICAL_ESCALATION_2026-10-01.md) — technical holds, canonical customer decisions and host-owned support tickets.

- [Evidence-based migration diagnosis and bounded handoff](./MIGRATION_DIAGNOSTIC_HANDOFF.md) — exhaustion is not irreparability; one independent diagnosis and a verified follow-up.

1. [Tenant capability contract — 2026-09-29](./TENANT_CAPABILITY_CONTRACT_2026-09-29.md)
2. [Bounded tenant migration repair — 2026-09-28](./MIGRATION_REPAIR_2026-09-28.md)
3. [Harness correctness repair and rollout — 2026-09-26](./HARNESS_REPAIR_2026-09-26.md)
4. [Code-agent harness checkpoint — 2026-09-17](./CODE_AGENT_HARNESS_CHECKPOINT_2026-09-17.md)
5. [Harness reliability appendix — 2026-09-17](./CODE_AGENT_HARNESS_RELIABILITY_CHECKPOINT_2026-09-17.md)

## Security practices

- [Secret scanning and synthetic test credentials](./SECRET_SCANNING.md) — safe fixtures, preserved redaction coverage, and GitGuardian incident handling without disabling detectors.

## Availability audits

- [Sandbox housekeeping](SANDBOX_HOUSEKEEPING_RECOVERY.md) — cleanup claims, retained ownerless candidates, capacity monitoring and unresolved billing.

- [Redis/Upstash availability and consistency audit — 2026-09-20](./REDIS_UPSTASH_AVAILABILITY_AUDIT_2026-09-20.md)
- [CORS preflight admission](./CORS_PREFLIGHT_RATE_LIMITS.md) — independent preflight budgets and Finder `429` diagnosis.

## Active integration guides
- [Legacy project agent channels](LEGACY_AGENT_CHANNELS.md) — raw send admission, inbox ownership, retired Meta utilities and callback rollout.
- [Manual-disabled connection execution](./MANUAL_DISABLED_EXECUTION.md) — companion projection guards, inbound history, Voice tool admission, wildcard denial and residual boundaries.
- [Trial execution resource freshness](./STARTUP_TRIAL_EXECUTION.md) — fail-closed live license projection at outgoing channel, social, outreach and voice boundaries; coordinated database rollout.

- [Pending plan startup](./PLAN_PENDING_STARTUP.md) — executor-owned admission of a pending backlog item without bypassing dependencies, WIP, review holds or retry budgets.
- [Monthly credit reset and protected balances](./BILLING_CREDIT_RESET.md) — atomic signup, non-accumulating plan allowances, bought/withdrawable funds and coordinated rollout.
- [Withdrawable credit consumption](./WITHDRAWABLE_CREDIT_CONSUMPTION.md) — wallet-funded tool/model/image usage, original-source refunds, payout concurrency and coordinated deployment.
- [Annual subscriptions](./ANNUAL_SUBSCRIPTIONS.md) — 10% annual pricing, verified paid coverage, monthly credits and Stripe promotion-code configuration.
- [Site setup launch and safe status feedback](./SITE_SETUP_LAUNCH.md) — minimum input, authenticated manager boundary, existing worker queue, and no replay of ambiguous starts.
- [Durable setup email receipts](./SETUP_EMAIL_DELIVERY_RECEIPTS.md) — service-only atomic delivery claims, exact payload conflicts, fail-closed retries, and operator reconciliation.
- [Zavu Voice business context](./ZAVU_VOICE_BUSINESS_CONTEXT.md) — shared AgentBase sources, section-aware prompt limits and resynchronization.
- [Zavu inbound voice lead linkage](./ZAVU_INBOUND_VOICE_LEAD_LINKAGE.md) — webhook-owned CRM contacts, transcript links, consent separation and retry behavior.
- [Server-issued visitor identity tokens](./VISITOR_IDENTITY_TOKENS.md) — scoped issuers, first-party support identity, atomic exchange, logout, and offline tests.
- [Instance context manual setup](./INSTANCE_CONTEXT_MANUAL_SETUP.md) — migration and model-limit configuration for robot context compaction.
- [Outstand comments contract](./OUTSTAND_COMMENTS.md) — response normalization, upstream failures, and offline regression tests.
- [Social comment conversations](./SOCIAL_COMMENT_CONVERSATIONS.md) — author/post/account grouping, explicit reply targets, preview metadata, and legacy rollout boundaries.
- [Outstand Instagram DM identity](./OUTSTAND_DM_IDENTITY.md) — participant/lead linkage, safe retries, manual-name preservation, and provider limitations.
- [Outstand deletion contract](./OUTSTAND_DELETION.md) — tenant authorization, remote deletion orchestration, and fail-closed retries.
- [Instance and requirement deletion](./INSTANCE_REQUIREMENT_DELETION.md) — explicit owner/admin authorization, exclusive requirement scope, and atomic database cleanup.
- [Social publishing contract](./SOCIAL_PUBLISHING.md) — scoped account IDs, media attachments, delivery state, and safe retries.
- [Exact publish destination connections](./PUBLISH_DESTINATION_CONNECTIONS.md) — persisted destination IDs, multi-route tools, queue/provider fidelity, legacy selection, and offline tests.

These integrations still exist, but verify configuration details against the referenced implementation before operational changes:

- [API-key authentication](./README-ApiKeyAuth.md) — active; middleware exceptions and environment behavior have evolved.
- [SendGrid](./README-SendGrid.md) — active; branding, membership, and sandbox behavior have evolved.
- [ScreenshotMachine](./README-ScreenshotMachine.md) — active; vendor pricing and credentials are time-sensitive.
- [Team invitations](./README-TeamInvite.md) — active; historical test and limit claims may no longer apply.
- [WhatsApp template approval](./WHATSAPP_TEMPLATE_APPROVAL.md) — active; Twilio approval category and retry behavior have evolved.

## Implementation history

These files explain previous fixes or migrations. They are useful for context, not as current architecture specifications:

- [Plan lifecycle fix](./PLAN_LIFECYCLE_FIX_SUMMARY.md) — partially superseded by atomic plan state and the single-active-plan invariant.
- [AgentMail timestamp validation](./AGENTMAIL_TIMESTAMP_VALIDATION_FIX.md)
- [AgentMail fallback search](./AGENTMAIL_FALLBACK_SEARCH_FIX.md)
- [Generate-image tool formats](./GENERATEIMAGE_TOOL_FIX_SUMMARY.md)
- [IMAPFlow migration](./MIGRATION-IMAPFLOW.md)
- [Rate-limit handling](./RATE_LIMIT_ERROR_HANDLING.md) — current fallback behavior is broader than this record.
- [Streaming timeout fixes](./STREAMING_TIMEOUT_FIXES.md)

## Maintenance policy

- Prefer architecture checkpoints and active integration guides over fix summaries.
- Add a capture date to architecture snapshots and point-in-time audits.
- Delete proposals that were never implemented and summaries superseded by canonical documentation.
- Do not publish API keys, shared demo credentials, tokens, or environment values.
- Keep documents below 500 lines; split appendices when necessary.
- Centralize shared infrastructure knowledge here instead of duplicating it across frontend repositories.
