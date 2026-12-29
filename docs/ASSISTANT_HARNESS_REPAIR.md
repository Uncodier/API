# Assistant harness repair — access without conversation lock-in

**Decision: 2026-12-29.** Applies across Robots Ask, not just an editor. See the [tool contract](ASSISTANT_TOOLS_CONTRACT.md) and [plan controls](ROBOTS_PLAN_CONTROLS.md). This is an acceptance checklist, not a production release report.

## User outcome

An authenticated member should be able to complete the same authorized work in the Assistant as in the product. A previous private answer, a denied operation, a different tool or a change of topic must not remove unrelated capabilities. Private means a limited audience, not disposable or unusable.

* The verified actor, instance owner, workspace owner and data owner can be different people. Check instance visibility, Team Access, row permissions, action and destination as that actor. Never grant a collaborator the owner's identity.
* Keep one Assistant and one decision loop. Skills teach; tools perform operations. No keyword classifier, secondary planner, per-tool chat endpoint or alternate grant. A selection is a reference, not execution consent.
* Keep the shared timeline separate from requester-only answers. Reauthorize before using private sources, including during a follow-up. Never copy raw results, credentials, private arguments or their derivatives into an unrelated tool, shared memory, logs or a workflow. A writable destination alone is not proof of an authorized audience.
* Preserve user confirmations, cancellation, revocation, billing, revision checks and operation receipts. Never resume by repeating a charge or an uncertain effect. Do not cap successful turns. A restriction on one operation is not a failure of the whole task.

## Acceptance and rollout

### Catalog inventory (186 mapped names, 2026-12-29)

Classification by required evidence, not a grant or a claim that every alias is registered. Verify both discovery and dispatch; do not infer operation-level parity from matching names.

| Surface | Names | Admission and exceptions |
| --- | ---: | --- |
| Business and utility candidates | 85 | Remaining screen-map entries, including CRM, procurement, Records, commerce, communications, skills, research and legacy aliases. Use common definitions and actor/screen checks. Check each action separately: e.g. Records trash, secret management, publishing, approval and billing still require their own policy. |
| Environment | 50 | Cloud files, delivery, filesystem/process tools, sandbox, deployment, tracking, archive, provisioning, coding agents and repo updates. Match the persisted environment; do not introduce a competing runner. |
| Host lifecycle and diagnostics | 22 | Requirement, plan, history, artifact, manifest and harness tools, finish and verification controls, including the retired reconciliation name. Keep control of the active run with its host. |
| Live authority or channel | 21 | HR/recruitment, sales contracts, channel setup, account verification/project switching, connector gateways and support. Do not synthesize user replies or reuse live credentials. Some reads may be delegable once they have actor-scoped authorization. |
| Bound resource | 8 | Screen context and Canvas tools. Delegated revision verification is not permission to read, export or edit a document. |

### Checks

**Business tool parity:** use the common Assistant catalog. A verified Ask action and a matching in-process objective permit are alternative proofs, not interchangeable credentials. Share operation schemas, implementation, screen checks and effect receipts. Keep human approval, live account bindings and runtime controls separate. The first delegated write adapter is [CRM batches](ASSISTANT_LEAD_BULK_OPERATIONS.md); its deployment requires `20261229031700_business_lead_batches`. Test both cloud and workspace hosts and deny ordinary workflows, spoofed bindings and stale leases. This does not grant unattended access to HR, private connectors or editor contents.

**Scheduled objectives:** a requirement's assigned runner can belong to another member. A verified active claim must match site, requirement owner, runner, session, generation and lease. For different owners, require current parent RLS, original working access (not merely a read-only share), workspace permissions and actor-filtered attachments. Never impersonate the instance owner or apply this exception to orphan plans. A confirmed denial pauses with `assistant_execution_instance_access_denied`, not a minute-by-minute retry. Deploy `20261229031600_requirement_runner_actor` before the workers. A paused objective requires an authorized resume, not a new import.

1. **Change of topic:** after a private report, a new direct Ask can use its normal independent tools without seeing the report. A real follow-up can still retrieve the report privately. A revoked or changed source cannot be substituted. Test fresh, expired and mixed requests.
2. **Composition:** exercise direct and routed tools before and after a resource call and a rejection. Never dispatch arguments derived from a restricted view to an unrelated destination. Continue independent work from a clean view. Keep attempted effects and receipts distinct from proposed calls.
3. **Collaboration:** test two members on the same instance. The requesting member may analyze explicitly linked Records visible under their own RLS and reopen their private answer. Another member, including the instance owner, cannot inherit that answer. Revoke one row, screen or instance and test again.
4. **Parity still required:** audit site-owner-only Records search/writes, connector grants, HR, plan controls and trash separately. Replace ownership-only checks only where an actor-scoped implementation and negative tests exist. Support multiple authorized sources and private deliverables without sending private text to a shared sink. Test prompts with explicit links and editor selections together.
5. **Continuity:** verify disconnection before/after a paid call or a save. Restore only authorized references and verified receipts; reconcile uncertain outcomes. Do not transfer a live grant to cron. Check collaborator handoff separately from live access.
6. **Release gate:** run offline Assistant, connector, database and tool suites; verify role parity and client reload on staging. Record failures by stage and safe code, never payload. Deploy compatible schema before API, drain in-flight turns, and verify the actual deployed revisions. Do not treat green unit tests as proof of rollout.