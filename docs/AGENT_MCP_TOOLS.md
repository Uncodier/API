# Agent MCP tools — acceptance and audit record

Contract: 2026-12-29. A template initializes assignments once. It never supplies a runtime fallback. `active: false` and missing both mean off. **Zero active MCP tools is valid.** No required MCP tool, default badge, automatic reset or reseeding on a read, role edit, restart or deployment.

## Acceptance matrix

| ID | Required behavior | Reproducible check |
|---|---|---|
| AM-01 | Explicit assignments in `agent_mcp_tools`, site + agent + canonical tool unique, attribution, scoped writes, cascade. | Try wrong tenant, duplicate, unauthorized write, delete agent. |
| AM-02 | Migrate current native capabilities once. Initialize new agents from all insertion paths. Preserve explicit choices and prior runtime scope. | Compare Chat, Support, Sales, CMO and Voice before/after; disable all, change role, reload. |
| AM-03 | Display every name in the Robots/Workflows picker once, including unassigned tools. Do not use `agentAccess` to filter the inventory. New names start off. | Compare sorted canonical names with `/api/workflows/mcp-catalog`; assign an additional tool, reload, execute, revoke. |
| AM-04 | Authorized per-agent GET/PATCH. Only validated names and boolean states; atomic batch, server actor, no cross-site access. | Submit malformed, duplicate, unknown and mixed batches; verify no partial write. |
| AM-05 | Saved agent editor: `?tab=tools` follows Makinari Skills: toolbar search, category navigation, one card per tool with explanation and an autosaving footer switch. No batch or manual save step. | Toggle two cards, resolve in reverse order, fail one request, change tabs and revisit two agents. Check profile/context/connectors are unchanged. |
| AM-06 | Only active, compatible, authorized tools reach the model. Preserve internal non-MCP functions and connector grants. No unconditional instructions to use disabled tools. | Capture command schemas and prompts with zero, one and several active tools. |
| AM-07 | Enforce policy again at execution including aliases, dotted calls, persisted commands and revocation. Never fall back to another executor on denial. | Disable between discovery and execution; attempt direct and alternate names. |
| AM-08 | Respect caller, channel, screen, approval and tenant boundaries. No new public or voice privileges from member access. | Compare member, visitor, live call and unrelated tenant. |
| AM-09 | Inventory other runtimes. Keep general MCP, unrelated Ask, Workflows and legacy profile fields independent. | Regression tests and explicit record of unsupported paths. |
| AM-10 | Large catalogs: evaluate bounded discovery and token cost before broad rollout. | Compare direct vs routed schemas and authorized search in staging. |

## Audit procedure

Use an isolated database and synthetic accounts; never include credentials, private requests or tool arguments here. Record executed checks separately from intended checks. A passing unit test does not establish live provider or deployment readiness. Per-action user settings are future work; mandatory operation policies always apply.

## Implemented scope

- AM-01/02 — `agent_mcp_tools` is private to the backend (RLS, no browser grants). Migration `20261229010000_agent_mcp_tools` backfills once and installs an AFTER INSERT trigger, including independent agents and automatic provisioning. No role/update trigger. No copy of the registry or of schemas in assignments. Seeded rows have no human author. Each PATCH records the last actor and timestamp, not a historical audit trail.
- The old generic Chat host used the same ten tools regardless of role: `skill_lookup`, `read_document`, `catalog_commerce`, `promotions`, `reservations`, `reservation_schedules`, `block_calendar_time`, `calendars`, `scheduling`, `checkout`. Seed these with `active=true` except exact native boolean opt-outs in legacy tools or configuration. Do not infer grants from labels/Activities. `initial_scope` limits the original assignment to Chat, Support and eligible Voice registrations, not specialist Sales/CMO commands. Explicit changes clear that flag; Sales/CMO MCP access additionally requires an owned private conversation. Their existing non-MCP functions are not switches.
- AM-03/04 — `GET` and `PATCH /api/agents/{agentId}/tools?site_id={siteId}` require a verified workspace administrator/owner session. PATCH accepts only `{ "changes": [{ "name": "checkout", "active": false }] }`. One upsert, not a full profile update. Both return `{success, tools}` with canonical name, label, description, category, actions, active, memberOnly. Do not send actor IDs or executable schemas. No reset endpoint.
- AM-05 — `market-fit` uses authenticated `apiClient` for persisted IDs. Each footer switch submits exactly one assignment immediately. Only the pending card is locked. A full PATCH response confirms only that tool; stale sibling states are ignored. Unconfirmed writes show an error and restore the last confirmed state. A template draft has no assignable ID; editing legacy draft data is not an MCP grant. Save the agent first.
- AM-06/07/08 — `configureMessageTools` runs before submission in all four message hosts. The evaluator uses the persisted command as an upper bound, checks assignments again and reconstructs the handler. Private additions require live thread ownership, actor and screen checks. Disabled names never route through Composio. If grants cannot be loaded, no native tools are added. Voice applies assignment states on provider sync and checks again at the signed webhook; saving the editor does not initiate a provider sync. Disabled registrations may still be advertised remotely until sync, but callbacks are denied.
- AM-09 — Workflows' support activity calls the API message route; no second picker or dispatch table there. The general instance Assistant uses a separate workspace/instance policy. Its connector identity is not an instruction to restrict the whole workspace to a conversation agent. No changes to general MCP, Ask, unrelated automation or connector grants. Existing agent data retained.

### Compatibility boundary

The editor and Workflows share `pickerDefinitions` and `listMcpCatalog`. Use unbound definitions for display and overlay saved assignments by canonical name. Never dispatch a picker definition. The ten historical channel contracts take precedence on overlap. Only private conversations receive additional definitions. `agentAccess` now describes narrower member access, not catalog membership: `list` restricts `assets`, `campaigns`, `categories`, `companies`, `content`, `deals`, `leads`, `quotations`, `sales`, `segments` to lookup, and `search` allows `webSearch` with existing billing checks. Companies still require People and Leads and a tenant-linked projection.

Other Workflow tools require a live authenticated administrator session in an owned private conversation. API-key access alone is insufficient. The UI reports `adminOnly` and `ownerOnly` as applicable. These tools always use the scoped native router, even for a single assignment. The router rechecks the assignment subset, session, screen restrictions, arguments and underlying handler requirements. Assignment is not proof of an instance, credentials, approvals, funds or access to a resource. A host-specific operation can still be unavailable. Do not infer public, voice or connector privileges from this inventory.

### Full editor inventory and public Jobs handoff

GET also returns `managedTools`: name, label and managing context for non-legacy
tools outside the assignment catalog. These include request-bound native tools
and internal channel functions. The editor searches both sets. Managed entries
are informational, not available to PATCH, and never enter runtime discovery by
virtue of being listed. The catalog does not enumerate connected accounts.

`messageNativeDefinitions` adds the opt-in `apply_for_job` tool to assigned text
messages only. It is not a Voice or generic MCP registration. Install the web
repository's `20261231011000_agent_job_openings` migration before activation.
The server resolves the site after command and assignment checks. The existing
`NEXT_PUBLIC_APP_URL` must point to the Jobs web origin. `list` finds open jobs;
`apply` rechecks the public opening and hands off to the candidate-facing form.
No submission, candidate identity, consent or resume is handled by the tool.

## Offline evidence (2026-12-29)

AM-05 card redesign: the editor uses the same `SectionCard`, `SkillsSearch` toolbar portal, `QuickNav`, loading and empty states as Makinari Skills. The switch and details button live in the footer. 43 tests passed across four editor and Skills suites, covering 82 cards, search and navigation, individual autosave, reversed response order, all-off, rollback and a site switch. Authenticated visual comparison remains a staging check.

Picker parity follow-up (before the autosave redesign): 83 API tests (11 suites) and 40 frontend tests (3 suites) passed. Coverage included catalog comparison, scope downgrade, revocation, rendering 82 switches and search beyond the original subset. The previous 202/51 regression totals below refer to the initial implementation.

| Scope | Observed result | Remaining boundary |
|---|---|---|
| AM-01/02 | PostgreSQL 17 isolated SQL fixture: backfill with two opt-outs, insert, FK/uniqueness, privilege checks, all-off, role edit and delete passed; transaction rolled back and disposable cluster stopped. | Not applied remotely. Existing tenant schemas and PostgREST joins still require staging. |
| AM-03/04 | Compared the real Workflow GET response with the agent picker: identical 82 distinct names (10 channel + 72 private, including 61 requiring admin sessions). All 72 private definitions resolved in the registry. Counts are observations, not caps. | HTTP tests use database doubles. No live effects tested. |
| AM-05 | 51 tests across five frontend suites: detail editor, Tools, Channels, Connectors and save-agent. TypeScript compiler API: zero diagnostics for all six modified frontend source/test files. | Whole frontend typecheck exceeded Node's default heap. No live browser or hosted session tested. |
| AM-06/07/08/09 | API: 202/202 targeted tests passed across 23 suites, including `mcp-route`, `mcp-runtime`, message admission, aliases, no fallback, live screen changes, private binding, task policies, connector isolation, voice prompts, sync and signed callback denial. Full API `tsc --noEmit --incremental false` passed. | No real model, third-party calls or deployed worker/session verification. |
| AM-10 | Above four additional private schemas or for any admin-only addition, use the native router over the originally offered subset intersected with current assignments. Offline list/describe/call and revocation covered. | Threshold is provisional; latency, model selection quality and live costs unmeasured. |

## Release checklist

1. Review the production legacy shapes and any custom tool arrays. Rehearse the migration on a staging copy. Verify the ten canonical names against `supportNativeDefinitions`; old UI slugs never confer authority. Validate PostgREST linked-company projection and grants with two tenants.
2. Apply the schema before the API; drain old in-flight commands before switching workers (old schemas without assignment markers cannot authorize native calls). Release the editor last. Do not revert to a runtime that unconditionally restores tools.
3. From an admin session, disable all on A, keep B unchanged, reload and submit turns. Enable one lookup on A, verify its private result, then revoke during a turn. Verify no cross-site or visitor access. Confirm read-only actions, stale command denial, error UI and independent connector approvals.
4. Re-sync eligible voice agents and compare provider registrations and prompt against assignments. Verify a signed test callback on each side of revocation. Check quality, actual token consumption and latency in staging before broader rollout. No paid calls or remote migrations are part of offline validation.