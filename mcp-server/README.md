# MCP Server (Uncodie tools)

## Offline verification

Run `npm run test:mcp` from the repository root for Jest SDK contracts over HTTP
and stdio, remote-client regressions, security/routing and procurement boundaries.
No live credentials, providers or database are required. See
[MCP testing strategy](../docs/MCP_TESTING.md) for coverage and explicit limits.

MCP (Model Context Protocol) server that exposes the same agent tools used by the assistant (`getAssistantTools`). Two ways to run:

- **stdio** (this folder): run `npm run mcp`; Cursor or other clients spawn the process and talk over stdin/stdout.
- **HTTP**: deploy your API and expose `POST /api/mcp`; clients connect to your URL with an API key.

## Discover tools by workspace screen

In local `tools/list` results, each direct tool's `_meta["makinari.com/relevantScreens"]`
contains workspace navigation keys. `[]` means no recommended screen. The remote
proxy passes the remote server's catalog through without adding local hints.

For tools behind the ordinary native `tools` router, `list`, `search` and `describe`
return `relevantScreens` on permitted native tools. For example, to narrow native
results to tools useful on Campaigns, call:

```json
{"method":"tools/call","jsonrpc":"2.0","id":2,"params":{"name":"tools","arguments":{"action":"list","screen":"campaigns"}}}
```

The optional `screen` is an exact key for `list` and `search`, not a URL. Omit it
for normal discovery. It does not filter connected-account results or change
private screen-host catalogs. Relevance does not grant permission, select a host,
or provide the current page, selected record, or prompt to a tool.

## Tool results and argument corrections

[MCP tool results](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) use `isError`, not a separate success-with-warnings protocol code. For a confirmed success after a host-approved input correction, read **`structuredContent.status === "succeeded_with_corrections"`**. The same JSON is in `content[0].text` for text-only clients. The original tool output is under `result`. Ordinary calls keep their previous payload, including when an optional argument is omitted. HTTP and stdio use the same contract; the remote proxy passes through the remote server's decision.

For example, calling `requirement_backlog` with `action: "list"`, a valid `requirement_id` and `limit: 120` applies its documented page size of 20. The response has `isError: false` and includes:

```json
{
  "status": "succeeded_with_corrections",
  "automatic_retry": false,
  "corrections": [{"path":"arguments.limit","reason":"above_maximum","applied":20,"accepted":{"type":"integer","minimum":1,"maximum":50}}]
}
```

Use the result if the correction satisfies the request. Do not replay the call to clear the warning. If a different page is needed, use a valid size and the tool's pagination contract. If a preflight cannot safely fix the request, `isError: true` and `code: "INVALID_TOOL_ARGUMENTS"` identify a rejection **before execution**. Read `argument_issue`, `accepted` and `recovery`: types, bounds and explicitly public enum choices can be returned inline. For the complete current schema use `tools/list` (direct tool) or `tools` with `action: "describe"` and the same routed name. An execution failure or unknown remote outcome is not a preflight rejection.

Initial opt-ins are deliberately narrow:

| Tool and action | Supplied invalid value | Behavior |
| --- | --- | --- |
| `requirement_backlog.list` | Safe integer `limit > 50` | Use `20`; accepted range `1–50`. |
| `catalog_commerce.list` (via `tools`) | Safe integer `limit > 100` | Use `50`; accepted range `1–100`. |
| `leads.list` (via `tools`) | `sort_order: " ASC "` | Use `asc`. An unknown direction is rejected; choices: `asc`, `desc`. |

A JSON Schema `default` alone does **not** opt a field into invalid-value substitution. Native policies are defined by the host, never by call arguments. Writes, permissions, tenant/record IDs, filters and connector/provider payloads are not repaired by this mechanism. Do not infer unreported defaults applied inside a downstream provider.

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `MCP_SITE_ID` | Yes (for both) | — | Valid site UUID used to build the tool list (same context as the assistant). |
| `MCP_USER_ID` | No | — | User ID for tools that require it. |
| `MCP_INSTANCE_ID` | No | `default` | Valid instance UUID for tools that require it. Without one, `instance_history` is omitted; `default` is a compatibility sentinel, not a real instance. |
| `API_URL` | No | `http://localhost:3000` | Base URL for the API. Sets `NEXT_PUBLIC_API_SERVER_URL`, `NEXT_PUBLIC_API_URL`, and `NEXT_PUBLIC_APP_URL` for tools that make API calls. |

HTTP auth uses the **same API keys as the rest of the API** (middleware): `SERVICE_API_KEY` (env) or keys stored in the DB (`api_keys` table, validated via `ApiKeyService`). No separate MCP-specific keys.

---

Load these from `.env` or `.env.local`. The server uses the same code as the API (including `getAssistantTools` and tool implementations), so any environment variables required by the API (e.g. Supabase URL and keys) must also be available.

## HTTP endpoint (for hosting for others)

If you deploy your API (e.g. on Vercel) and want others to use your tools over the network:

1. Set **`MCP_SITE_ID`** (and optionally `MCP_USER_ID`, `MCP_INSTANCE_ID`) in your deployment environment.
2. Endpoint: **`POST https://<your-api-host>/api/mcp`**
3. Clients use the **same API keys as the rest of your API**: either a key from your DB (`api_keys` table, created e.g. via your keys API) or `SERVICE_API_KEY` (env). Send on every request:
   - **Header:** `Authorization: Bearer <api-key>`  
   - or **Header:** `X-API-Key: <api-key>`
4. Body: JSON-RPC 2.0 (e.g. `tools/list` or `tools/call`). Response is JSON-RPC.

Missing or invalid key returns 401.

Context headers `x-mcp-site-id` and `x-mcp-instance-id` override their environment
defaults. Malformed header IDs return 400; missing/invalid server configuration
returns 503, without constructing the tool catalog. Set a real instance UUID to
enable `instance_history`; no UUID is generated and no instance is auto-selected.
UUID validation is not authorization and does not change API-key admission.

Redis REST timeouts are separate from context errors. The adapter returns an
unavailable result; production rate-limit admission remains fail-closed (503).
See [Redis timeout diagnostics](../docs/REDIS_REST_TIMEOUT_DIAGNOSTICS.md) for
operation/stage attribution and authentication telemetry lifecycle handling.

**Example (curl):**

```bash
curl -X POST https://your-api.com/api/mcp \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

---

## stdio (local / Cursor)

Run from repo root:

```bash
# With required env set
export MCP_SITE_ID=your-site-id
npm run mcp
```

Or in one line:

```bash
MCP_SITE_ID=your-site-id npm run mcp
```

The process stays running and reads/writes JSON-RPC on stdin/stdout. Stop it with Ctrl+C.

## Add to Cursor

1. Open Cursor MCP settings (e.g. **Cursor Settings → MCP** or the MCP section in settings).
2. Add a new MCP server with:
   - **Command:** `npm run mcp` (or `npx tsx mcp-server/index.ts`)
   - **Working directory:** path to this repo root (the directory that contains `package.json` and `mcp-server/`)
   - **Env:** ensure `MCP_SITE_ID` (and optionally `MCP_USER_ID`, `MCP_INSTANCE_ID`) are set in the environment Cursor uses for this server (e.g. in the same config or via a `.env` file in the repo root that Cursor loads).

No URL or port is used; Cursor spawns the process and talks over stdio.
