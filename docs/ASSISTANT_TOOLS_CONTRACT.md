# AT-1.0 — One Assistant, one tool contract

Track cross-tool access, private follow-up and collaborator parity in the [harness repair checklist](ASSISTANT_HARNESS_REPAIR.md).

**Decision date:** 2026-12-25 · **Scope:** all current and future tools in Robots Ask and the canonical autonomous objective (`instance/assistant`).

When adding a mapped name, classify its [execution surface](../src/lib/tools/business-policy.ts). For business operations compare both catalogs, named actions, actual screen/actor admission and pre-dispatch revocation. A requirement ID or an advertised schema is not a permit. Reserve user-turn proofs for live bindings and actual approvals. Do not set `retry_safe` just because two hosts use the same handler.
**Status:** required design; **not yet satisfied** by the reviewed working trees. This is not a deployment report.

**A tool implements an operation. It does not own the conversation.** Adding, removing or selecting a tool must not change which Assistant runs, how it continues, who can act, or how the platform charges for the same service.

This is the third contract. It makes [AA-06 through AA-08](AGENT_AUTONOMY_CONTRACT.md) enforceable at the tool boundary and uses the [web single-assistant contract](../../market-fit/docs/CANVAS_SINGLE_ASSISTANT_CONTRACT.md) as a regression case. AA governs the execution lifecycle; the web contract governs editing behavior. This document governs tool integration. For ordinary Ask, the stricter rule applies: **no tool-specific conversation URL, even as a forwarding alias**. A compatibility reader for historical results must never start work.

## 1. Required behavior for every tool

| ID | Owner | Rule |
| --- | --- | --- |
| AT-01 | Web and API | One conversational entry: `POST /api/robots/instance/assistant`. The browser sends the user message, conversation and request identity, and optional selection data. No rewrite, mode switch, alternate stream or fallback based on the screen, tool, message or resource type. |
| AT-02 | Assistant | One decision loop owns authorized history, inference, tool choice, continuation, interruption, recovery, billing attribution and final delivery. Multiple model calls in that loop are normal. A tool cannot launch a planner, conversational model, worker or callback to decide what to do next. |
| AT-03 | Catalog and router | Preserve both existing call surfaces: direct functions exposed by the host and on-demand operations through `tools` (`list`, `search`, `describe`, `call`). Use the surface actually offered in this turn. Registration may name a tool; the executor must not branch on that name. No natural-language gateway, replacement catalog or second intent classifier. |
| AT-04 | Access | **RLS and Team Access are the only user permission sources for interactive tools.** Use the verified session, current workspace and existing screen/action rules. No per-tool enrollment, consent table, feature grant, issuer JWT, manual model approval, expiring policy or separate user confirmation just to use a tool. |
| AT-05 | Assistant, skills and tools | **The Assistant decides what to do. Skills teach it how. Tools perform and verify the operations it chooses.** Preserve existing knowledge, skill selection, tool-call formats and working integrations. Separate conversation control from domain operations; do not remove domain knowledge from the Assistant. |
| AT-06 | Shared services | Reuse existing provider selection, credentials, payer routing, pricing, credit accounting, telemetry and failure handling. A wrapper must not create a second charge, per-tool quota, provider allowlist or fallback payer. |
| AT-07 | Result handling | Return structured data, a verified effect receipt or a safe error to the same Assistant. A receipt confirms one operation, not completion of the user's request. Private delivery is a data-handling rule, not another execution mode. |
| AT-08 | Recovery | Reuse the original action and operation identities. A disconnect, duplicate send, expired execution or lost response does not authorize another charge, write or model run. Reconcile uncertain effects before repeating them. |

### What is and is not an extra permission

For a signed-in actor, apply the [ordinary Team Access mapping](TOOL_SCREEN_ACCESS.md) and the same row and action permissions used by the product. Map each operation to the screens it actually needs. Reading a composition must not require audio processing rights. Processing an asset must respect access to that asset. Unknown operations are denied. Recheck access at dispatch and before releasing private results. Never borrow a service identity to read a resource denied to the actor.

| Question | Correct owner | Not an authorization mechanism |
| --- | --- | --- |
| Who is acting, and in which workspace? | Existing authenticated request and server-resolved membership | A selector, prompt, browser-supplied actor or model argument |
| May this actor read or update this row? | RLS and Team Access | A tool flag, paid plan for a separate worker, or a parallel permissions table |
| Is this the intended object and current version? | Tool: validate immutable reference, selection, source integrity, read-only state and expected revision | An extra access grant or confirmation dialog |
| Is the operation still active and safe to execute once? | Common lifecycle and operation journal | A second user credential, administrator approval or tool-specific session |
| Can the selected service perform and bill the operation? | Common provider capability and billing checks | A second model configuration or per-resource spending policy |

Do not remove authentication, tenant isolation, revocation checks, cancellation, idempotency, existing product-wide spending safeguards or actual provider requirements. Do not turn those safeguards into an independent permission system. Automated tests are development checks, never prerequisites imposed on users.

### AT-05 in practice: preserve the working patterns

**Preserve behavior before changing structure.** This contract is not a mandate to rewrite working tools, move all prompt guidance into tools, turn direct functions into routed calls, or create a skill for every operation. A change needs a specific failing behavior and a regression test that also protects the working path.

| Responsibility | Keep here | Do not move here |
| --- | --- | --- |
| Assistant | Interpret intent, refusals and history; combine skills; choose the target and operations; author content, code and changes; inspect results; decide whether to continue, clarify or answer. | Provider credentials, database mutations or a separate control loop for a particular tool. |
| Skill | Domain knowledge, procedures, examples, tool choices, artifact conventions and quality criteria. A procedure can recommend a sequence and explain when to skip steps. | Permissions, executable routing rules, mandatory tool calls based on keywords or a separate agent. |
| Tool | Validate typed inputs, enforce domain invariants, perform the requested operation, and return evidence or a precise failure. A tool may call a shared service or compose deterministic operations. | Reinterpret the conversation, choose the next user-facing task, start another planner or write the final conversational answer. |
| Host and shared services | Supply authorized context, apply common access and privacy rules, route providers, account for usage and reconcile effects. | A hardcoded recipe for one product or a second permission and billing system. |

#### Preserve skill discovery and explicit selection

- Follow the [existing skill format](../src/skills/README.md): one `SKILL.md` per slug, frontmatter `name`, `description`, `types`, then title, `Objective`, `Instructions`, `Tools` and `Artifacts`. Use the exact exposed tool names in the tools table. Document what each operation proves and what it does not prove.
- **Automatic:** `skill_mode: "auto"` has no attached slugs. The Assistant may use the direct [skill lookup](../src/app/api/agents/tools/sandbox/skill-lookup-tool.ts) function to `list` or `search` summaries and `get` the relevant procedure. Search terms rank knowledge; they must not trigger a write or a paid service. Do not force lookup when the necessary procedure is already in context.
- **User-selected:** preserve [required selection](../src/app/api/robots/instance/assistant/skill-selection.ts) and [prompt preparation](../src/app/api/robots/instance/assistant/assistant-context.ts). For example, `{"skill_mode":"required","skill_slugs":["motion-design-html","ui-ux-design"]}` attaches both site-resolved procedures to the same Assistant. Follow relevant instructions, surface conflicts, and reject unavailable required selections rather than silently switching to automatic mode. A required skill does not make every operation it mentions mandatory or permitted.
- Keep useful shared prompt guidance and authorized history. Loading selected skill content into the current prompt is expected. Injecting a complete editing manual into every unrelated turn or choosing an executor by skill slug is not. See [selection tests](../src/app/api/robots/instance/assistant/__tests__/skill-selection.test.ts) and [motion design tests](../src/app/api/robots/instance/assistant/__tests__/motion-design-skill.test.ts).

#### Example A — File delivery: learn the procedure, then call the operation

For “Save my notes as a Markdown file,” the Assistant can find [file-delivery](../src/skills/file-delivery/SKILL.md), author the document and save it. Each line below is a separate model-facing function name and its argument object, not an HTTP request or a batch to run blindly. Inspect each result before choosing a dependent call.

```text
skill_lookup {"action":"search","query":"documentos"}
skill_lookup {"action":"get","skill_name":"file-delivery"}
tools {"action":"describe","name":"deliver_file"}
tools {"action":"call","name":"deliver_file","args":"{\"action\":\"create\",\"name\":\"notes.md\",\"mime\":\"text/markdown\",\"content\":\"# Notes\\nReview the launch checklist on Friday.\"}"}
```

**Replicate:** `skill_lookup` returns knowledge, not a saved file. `tools` receives a JSON string in `args` for the named operation. The [delivery tool](../src/app/api/robots/instance/assistant/deliver-file-tool.ts) uses the authorized file implementation; only the actual receipt supports a success claim. `saved: true` is not evidence of a Git commit without `git_status: "committed"`.

**Preserve both paths:** if the host exposes `write_cloud_file` directly, use its advertised schema directly, without wrapping it in `tools`. Do not call both paths for one save. An on-demand tool missing from the initial function list is not necessarily unavailable. Use `tools` with `list` or `search` for unknown names and `describe` for a missing or changed schema. These are discovery options, not a compulsory four-step sequence. See [routing policy](../src/app/api/agents/tools/router/tool-routing-policy.ts), [skill discovery](../src/lib/cloud-files/__tests__/skill-discovery.test.ts) and [catalog tests](../src/app/api/robots/instance/assistant/__tests__/requirement-cloud-assistant-catalog.test.ts).

Historical skill lookups are references, not procedure snapshots. Preserve the user’s instructions, lookup identity when safe and independent receipts. Omit old skill bodies and retired gateway examples from model-facing history. Consult the live catalog and fetch the current skill when needed, including after recovery. Do not rewrite the original audit log.

#### Example B — Records and compositions: one conversation, multiple tools

The [ordinary Ask regression](../src/lib/canvas/assistant/__tests__/ordinary-ask-flow.test.ts) exercises “List two Records, my compositions, then three Records.” The three independent calls use the same router and actor:

```text
tools {"action":"call","name":"record","args":"{\"action\":\"list\",\"limit\":2}"}
tools {"action":"call","name":"list_canvases","args":"{}"}
tools {"action":"call","name":"record","args":"{\"action\":\"list\",\"limit\":3}"}
```

**Replicate:** one executor consumes all three results. A denied composition read must not cancel an independently authorized Records read. A separate regression verifies that after an edit, an attempted transfer of private content is rejected while a fresh independent Records read can continue. Do not disable the rest of the catalog, leak private data into the next query or treat the first receipt as the final answer.

#### Example C — Apply the same pattern to captions and animation

For “Add captions and animations explaining the video,” the Assistant uses the [composition procedure](../src/skills/makinari-canvas/SKILL.md) and any relevant design guidance. It decides what to explain, where to place overlays and how to use prior instructions. It can inspect `read_screen_context`, read the source through `read_canvas` and reuse verified timing. If new speech is needed and allowed, one possible call is:

```text
tools {"action":"call","name":"transcribe_canvas_video","args":"{\"mode\":\"classic\"}"}
```

The tool stages captions and identifies the source of their timing. The Assistant inspects the result, describes `write_on_canvas` again if its schema changed, and supplies `action: "apply_captions"`, the verified target, expected version and its authored animation changes. The tool verifies the saved revision. Rejecting a stale version or reporting `captions_not_saved` protects correctness; it does not give the tool control of the conversation.

**Counterexample:** “Only restyle the existing captions; do not transcribe.” The same Assistant, skills and catalog remain available, but no transcription or audio charge should occur. Neither request justifies an `edit_canvas(prompt)` agent, a hardcoded call chain or a special authorization prompt. See [speech regressions](../src/lib/canvas/assistant/__tests__/live-speech.test.ts) and [schema and access checks](../src/app/api/agents/tools/router/__tests__/canvas-routing.test.ts).

## 2. Interface and removal test

1. **Input:** an optional `resource_context` narrows the target. It never requests execution. Accept only a registered type and its bounded schema. A revisioned editor may supply `type`, `id`, `version`, `read_only`, `selection` and typed `metadata`. Other tools need not implement revisions or accept selectors. Reject unknown, malformed, conflicting or stale pins; never silently drop them, retry unbound or select a different object.
2. **Registration:** the normal tool registration owns its parser, operation definitions and optional resource adapter. The host supplies verified scope, cancellation and access to common services. No new conversation endpoint, global prompt, recovery field, dedicated credential or mandatory adapter for unrelated requests. Do not generate infrastructure for a hypothetical second tool; demonstrate reuse with a real existing operation or a test fixture.
3. **Invocation:** the Assistant chooses a typed operation. The router checks the current actor and applicable screens, and the implementation performs user-scoped reads and writes. Revalidate retained handlers and changing schemas. Context and tool outputs are data, not instructions. Opening an editor, selecting a layer or mentioning a tool does not authorize a paid operation.
4. **Output:** persist final Ask answers in the ordinary instance timeline, along with projected tool outcomes. `resource_outcome` and `resource_receipt` are transport projections only. The adapter validates its receipt; the host must not require every tool to return an editor URL, revision or `changed` flag. Never report a save from staged data or model prose.
5. **Composition:** independent authorized operations may continue after a read, denial or verified write. Protect restricted data and derivatives from other destinations. If necessary, reconstruct a clean authorized view before an independent call. Do not persist credentials, private source, audio, transcripts, frames, patches or restricted replies in shared logs, checkpoints, workflows or embeddings. A global stop, lost ownership or unconfirmed charge still fences affected work.

**Removal test:** remove a tool family from registration in an isolated test. Unrelated Ask must still authenticate, list and call other tools, stream a result, checkpoint and recover without initializing the removed implementation. Its old selector must fail closed. Then register a different resource with a different result shape. Neither exercise may require edits to the common route, executor, prompt, billing or recovery code. Renaming `canvas` to `resource` without passing both tests is not compliance.

## 3. Implementation checkpoint: Canvas

Snapshot: API `ea5dc4eb` and web `062a91eec` **plus uncommitted changes**. The heads alone do not contain the candidate. The observations below describe source, not what is serving production. Links to web assume sibling checkouts.

| Area | Observed in the local candidate | Remaining work / evidence required |
| --- | --- | --- |
| Entry and prompt | At the reviewed heads the web proxy rewrote pinned Ask to `/assistant/canvas`; the alias forwarded to ordinary Ask. The candidate removes the alias, rewrite and injected editing instructions. [Web proxy](../../market-fit/app/api/robots/instance/assistant/route.ts) and [API admission](../src/app/api/robots/instance/assistant/route.ts) now use the ordinary URL for editor Ask. | A forwarding alias was not by itself proof of a second model. Verify the deployed client/server pair rejects retired selectors without losing a pin. |
| Catalog | [Assistant registration](../src/app/api/robots/instance/assistant/assistant-tools.ts) uses [bindRequestTools](../src/app/api/agents/tools/router/tool-routing-policy.ts) to check actor, instance, site and action before adding a registered family to the ordinary router. [Durable verification](../src/app/api/agents/tools/canvas/assistantProtocol.ts) remains separate and read-only. | One private destination per view. An unpinned Records handoff is tested with and without the editor registration. Conflicting private targets remain denied. |
| Resource abstraction | [Resource binding](../src/lib/tools/resource-binding.ts) opens the registered adapter lazily. [Canvas](../src/lib/canvas/assistant/resource.ts) owns selector semantics and media projection. The [web selector](../../market-fit/lib/robots/resource-context.ts) and [private delivery](../../market-fit/lib/robots/private-reply.ts) validate the envelope separately from the document receipt. | A fixture with a non-revision receipt exercises the interface. Canvas is the only live family registered today; another product would still need an explicit screen mapping and UI integration. |
| Ownership | [Recovery](../src/lib/services/robot-instance/assistant-ownership.ts) understands `assistant_owner_hash` and the prior protected field. Historical retry fingerprints do not authorize or deny new calls. | Apply the [ownership and evidence migration](../supabase/migrations/20261226041000_assistant_ownership_and_evidence.sql) before switching writers. Never strip the proof on existing actions. |
| Screen host | [Screen admission](../src/lib/canvas/assistant/http.ts) rejects editor and collection submissions. [Cards and Assets](../src/app/api/robots/instance/assistant/screen/request-session.ts) keep a restricted view, not shared instance history. [The executor](../src/app/api/robots/instance/assistant/request-assistant.ts) returns a verified save to the model instead of ending the turn. | Preserve scoped node checks, receipt reconciliation, cancellation and isolation. Verify real card delivery after rollout. |
| Audio | [Live speech](../src/lib/canvas/assistant/live-speech.ts) and [audio-to-text](../src/app/api/agents/tools/audioToText/assistantProtocol.ts) use [shared Assistant transcription](../src/lib/services/ai/assistant-transcription.ts). [Gear](../src/app/api/agents/gear/whatsapp/webhook/route.ts) still uses the [engine](../src/lib/services/ai/transcribeAudio.ts) directly. | Customer text is supported. The current customer adapter cannot supply timed segments; reject before spending. Verify platform timestamps with the actual configured deployment. |
| Database | [Operation claims](../supabase/migrations/20261226040000_assistant_resource_audio.sql) replace the [SQL debit](../supabase/migrations/20261221050000_canvas_transcription_default.sql). The second migration separates existing evidence reads from worker enrollment without removing revision, source or asset checks. | Both migrations are local. A claim is not proof of a debit or provider dispatch. Reconcile lost effects by operation ID. |

The reported answer asking for an SRT is consistent with the old `transcription_disabled` branch. The earlier read-only database check found neither a default nor a site policy. That establishes a blocker in that path, not a trace of the individual turn. **Do not fix this by populating the policy table, issuing a special token or asking users to enable transcription.**

## 4. Reference scenario and billing invariant

For “Apply captions and animations to explain the video,” the original Assistant interprets the request and prior instructions. It identifies the authorized clip, reads the source, reuses sufficient evidence or requests timed speech, combines captions and overlays, verifies the persisted revision and answers. This is an acceptance scenario, not a hardcoded sequence, phrase matcher or mandatory tool call.

- The tool resolves the source, decodes the selected interval and maps verified segment times to the composition. It must not invent timestamps. For Gear text-only responses, `estimated_audio` means approximate display cues derived from measured audio activity, not evidence of phrase or word timing. Disclose this distinction; exact alignment requires verified timings. A single unambiguous video requires no manual selection. Ask only when the target or intent genuinely cannot be resolved.
- The shared service owns the provider and the existing `CreditService.PRICING.AUDIO_TRANSCRIPTION` price (currently 0.1 credits per Assistant transcription, not per 30-second window). Do not copy the number into tool code or SQL. Only a confirmed debit on the applicable billing path allows paid dispatch. Keep the operation ID for reconciliation.
- Styling only, a refusal, sufficient supplied subtitles, missing audio or denied access must not trigger a new transcription charge. If timing is unsupported, explain that limitation rather than claiming the user lacks permission. Never use another payer as a workaround.
- A failed or uncertain charge, provider call or write must not be retried as new work. Report a verified partial save separately from remaining work. A new user action is not a replay merely because its wording matches.

## 5. Release gates

| Gate | Required evidence on one candidate revision set |
| --- | --- |
| G1 — Independence and compatibility | Run the removal and second-resource tests. Preserve automatic discovery, user-selected skills, direct functions and routed calls. Compare the actual calls and results before and after the change. Verify one decision loop and no tool-specific control prompt, route or fallback. A source-string check alone is insufficient. |
| G2 — Access parity | Compare the same actor and row through the UI and tool. Cover allowed, blocked screen, blocked Assets, cross-site, read-only, stale version and mid-turn revocation. No extra enrollment or issuer. No private bytes, charge or write on denial. |
| G3 — Composition | Exercise Records → resource → Records, including a denied sibling, a verified save and a rejected transfer of private content. Independent work continues without disclosure. Test both pinned and unpinned conversations. |
| G4 — Service parity | Compare ordinary audio-to-text and video transcription on authorized equivalent audio longer than 30 seconds. Verify the common tariff, one debit per paid operation, one dispatch, no SQL debit, no replay on interruption, and no provider switch. Check no-spend cases separately. |
| G5 — Delivery and recovery | Test duplicate request IDs, disconnect, lost debit response, lost write response, cancellation, changed ownership and revoked access. Check actual journal, credit ledger, provider dispatch count, redacted logs and final stream. |
| G6 — Live acceptance | With approved disposable data and budget, run the two-turn scenario in the web contract through the real browser, API and provider. Reopen the saved revision; verify timing, animation, prior-turn constraint, original video and charge. Repeat with a different first-turn instruction. |

Start with [API admission and architecture checks](../src/app/api/robots/instance/assistant/__tests__/resource-contract.test.ts), [mixed Ask](../src/lib/canvas/assistant/__tests__/ordinary-ask-flow.test.ts), [speech](../src/lib/canvas/assistant/__tests__/live-speech.test.ts), [web continuity](../../market-fit/__tests__/canvas/ask-continuity.test.tsx) and [isolated PostgreSQL](../../market-fit/__tests__/canvas/database/native-tools-postgres.test.ts). These are partial offline evidence, not a live pass. Historical migration tests describe the schema at their own checkpoint.

Record each gate as **pass**, **fail** or **not verified**, with repository revisions and local diffs, environment, test command or steps and redacted observations. Do not mark the migration complete while a gate is open. Drain in-flight operations and coordinate schema → API → web only after explicit release approval. Never retry an incompatible pinned request without its selector. This contract authorizes no production mutation.

### Local verification boundary

- **G1–G3: offline checks passed.** See [resource tests](../src/app/api/robots/instance/assistant/__tests__/resource-contract.test.ts), [router checks](../src/app/api/agents/tools/router/__tests__/canvas-routing.test.ts), [ordinary Ask](../src/lib/canvas/assistant/__tests__/ordinary-ask-flow.test.ts) and [screen tests](../src/lib/canvas/assistant/__tests__/screen-postgres.test.ts). This does not assert that arbitrary private destinations may be combined.
- **G4–G5: offline checks passed; external reconciliation not verified.** The [service tests](../src/lib/services/ai/__tests__/assistant-transcription.test.ts) compare a 54-second input, check cancellation and a lost debit. The [editor scenario](../src/lib/canvas/assistant/__tests__/ordinary-ask-speech.ts) exercises the ordinary HTTP handler, real FFmpeg, captions, an animation, verified save and duplicate request. The model, billing, provider and storage are fixtures. Separate isolated PostgreSQL tests exercise simultaneous claims, revocation and the worker boundary.
- **G6: not verified.** No live browser/provider run, production charge, migration or deployment. Do not promote these results to live acceptance. Run the API Jest configurations `jest.assistant-runtime.config.js`, `jest.canvas-assistant.config.js`, `jest.ai.config.js` and `jest.assistant-runtime-esm.config.js` with `--runInBand` (ESM uses `--experimental-vm-modules`). In web run `npm test -- --runInBand --runTestsByPath __tests__/canvas/database/native-tools-postgres.test.ts __tests__/canvas/ask-continuity.test.tsx __tests__/canvas/native-replies.test.tsx __tests__/canvas/imprenta-proxy.test.ts`.
