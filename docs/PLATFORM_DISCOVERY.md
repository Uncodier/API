# Dynamic platform discovery

Ordinary Robots Ask and owned cloud/workspace requirements can receive a virtual `MAKINARI.md` in the `tools` description. [Assembly](../src/app/api/robots/instance/assistant/assistant-tools.ts) uses server-selected identity and the current screen-access read. A missing access snapshot disables this hint, not normal tool authorization. The [router](../src/app/api/agents/tools/router/assistantProtocol.ts) filters the host's actual routed definitions. The [index](../src/lib/tools/platform-knowledge.ts) ranks visible launcher topics, tool names, descriptions, declared action values and bundled Makinari skill metadata locally. Only the public launcher index is shared between actors. No model, provider query or resource inspection is needed for the map.

The map is bounded to 2,600 characters. It contains identifiers, not objective text, raw tool descriptions, record data or credentials. `skill_lookup` remains the source for complete procedures and site-specific skills. The [platform guide](../src/skills/makinari-platform/SKILL.md) describes strategies, not a tool allowlist.

## On demand

When the host advertises `explore`, use one of:

```json
{"action":"explore","screen":"reservations"}
```

```json
{"action":"explore","query":"prevent stockouts"}
```

Discovery checks current permissions again. Exact screen queries include up to four public FAQ answers. Queries return up to five UI topics and twelve ranked tools. Related screens are weighted by shared tool specificity. Action hints are partial; only the current published schema establishes the contract. Unknown categories remain searchable. Missing screen policy still denies a tool. Neither UI guidance nor a tool match demonstrates a license, successful operation or approval.

Direct tools remain in the host tool list. Dynamic resource bindings and external accounts are not probed: use existing authorized `list`/`search` and `describe`. Private connector turns, dedicated screen hosts, restricted views, generic MCP and unbound workflow catalogs cannot use the general exploration action. Do not substitute a native operation for a provider task.

## Release and checks

The web launcher exports a versioned `platform-manifest.json` in the `makinari-platform-v1` artifact. Stage the file from the trusted matching web release in the API pipeline. Set `MAKINARI_PLATFORM_MANIFEST` to its local path. The prebuild step validates and imports that file; without it, the checked-in snapshot is validated and used. There is no automatic cross-repository download. `--check` compares against a supplied artifact, or validates the bundled snapshot alone when none is staged. A mismatch in launcher data does not control native registration. Never hand-edit generated entries.

```sh
npm run platform:manifest -- --check
npm run test:ai -- --runTestsByPath src/app/api/agents/tools/router/__tests__/platform-discovery.test.ts
npm run test:harness -- --runTestsByPath src/app/api/robots/instance/assistant/__tests__/requirement-cloud-assistant-catalog.test.ts
```

These tests exercise a synthetic new registration, permission changes and the real router without a live model or workspace. They are not evidence of model selection or deployed parity.