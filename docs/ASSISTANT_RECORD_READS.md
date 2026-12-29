# Native Records in Instant Assistant

Use `tools` with `action: "call"`, `name: "record"` and the arguments below encoded in `args`. `tools.search` discovers tools; it does not search records. `memories.list` searches saved agent memories only. The existing Records screen and actor permissions still apply. A private turn grounded in explicit Record links remains restricted to those links.

Deploy `20261229031500_ask_record_actor` before the corresponding API. For explicit linked Records, a signed-in member of a shared instance can now request and reopen **their own** answer under current instance and Records RLS and screen access. Sharing an instance does not share a private answer. Mixed connector answers still require instance ownership. This is not a grant to the site-wide `record` or `verify_record_updates` tools.

| Task | Native `record` arguments |
| --- | --- |
| List all records in a category | `{"action":"list","category_name":"Facturas"}` |
| Filter a category by status and a custom field | `{"action":"list","category_name":"Facturas","status":"active","data_filter":{"period":"Q3"}}` |
| Find related records by meaning within the same category | `{"action":"search","category_name":"Facturas","query":"cargos recurrentes por almacenamiento"}` |

For `create`, supply a nonblank `title` and an active `category_id` UUID. `bulk_create` requires both on **each** item. If the ID is unknown, use `record_category.list` to find the matching category (e.g. `{"action":"list","name":"Ads"}`). Use an unambiguous match; ask for clarification if needed. Never invent an ID, choose the first result by default, or send `category_name` on a write. A missing category is a preflight `fix_arguments` failure, not an automatic correction. Do not replay an uncertain write.

`category_name` matches an exact name, ignoring case; use either that name or `category_id`. If the name is ambiguous, use the returned candidates to disambiguate; do not pick the first one or retry without the filter. For partial category names, use `record_category.list` with `name` first. `title` is a literal case-insensitive substring of the title; `data_filter` is JSON containment (value types matter). Do not use `data`, a `filters` wrapper, or the outer router's `category` to pass filters.

`list` includes unembedded records and orders newest first. `search` ranks non-trashed, indexed records by cosine similarity above 0.5, after the same site and field filters. An empty semantic search does not establish that the category is empty. If semantic search is unavailable, it returns a failure, not an unfiltered list. On either action `data.total` counts the full matching set, not the current page. Use `limit` (1–100) and `offset` with unchanged filters to continue.

Deploy migration `20261216020000_assistant_read_records` **before** deploying the application. Both actions use this service-role-only RPC. No new embeddings or data migration are required to list records; semantic coverage depends on the existing record embedding pipeline.