# Legacy project agent channels

These restrictions apply to the raw AgentMail send endpoint and the old Meta
Cloud API adapter, not all provider APIs. Deploy the service-only projection
with `legacy_channels_allowed` before these guards. Missing policy or an outage
fails closed; a raw Credits Monthly site, even after paid coverage expires,
cannot use these routes to select a default or its sole paid connection. Use
explicit, licensed delivery for add-on connections.

The shared legacy workspace IMAP/SMTP configuration resolver requires the same
fresh site capability before it reads any cached mailbox settings or token.
Worker preflight is not permission for a later direct API mailbox read. Operator
transactional email and an explicitly authorized connection are separate paths.

| Route | New boundary |
| --- | --- |
| `POST /api/integrations/agentmail/messages/send-message` | Verified user bearer; current management of `site_id`; active projected `agent_email` inbox; provider record attested for this site and exact inbox. Optional `inbox_id` can only confirm that inbox. The projection is read again immediately before sending. |
| `POST /api/integrations/agentmail/webhook/message-received` | Bounded Svix-verified payload. Project agent work requires an exact, unambiguous inbox match, provider ownership and live default-channel permission. Neither a shared domain, the email author nor a body/query site selects a project. |
| `POST /api/integrations/whatsapp/send`, `.../agent` | Retired (`410`): no tenant-bound outbound Meta credential. Neither route performs DB, provider or inference operations. |
| `GET`, `POST /api/integrations/whatsapp/webhook` | GET challenge; POST signed, operator-bound Meta number/site, licensed history only. See [callback configuration and compatibility](../src/app/api/integrations/whatsapp/README.md). |

The raw email route supports `email` **or** `to`, optional `cc`/`bcc`, `subject`
and `text`/`message`/`html`. It rejects sender, reply-to, arbitrary headers,
attachments, identity, tracking and conversation fields instead of silently
sending without their semantics. No tenant history is read or written by this
standalone send. A provider timeout or lost receipt is unconfirmed: **do not
resend automatically**. This raw route has no delivery idempotency journal.

## Rollout and limits

- Inventory callers before rollout. Old, BYOK-only or manually configured
  AgentMail inboxes without the shared provider's verifiable site-bound
  `client_id` cannot use these project send/receive paths. A provider key
  rotation invalidates the binding. Inspect and reconcile existing resources
  privately before cutover; do not copy IDs or grant exceptions based solely
  on mutable settings. See [project channel setup](PROJECT_CHANNEL_SETUP.md).
- Authorized shared Gear email and signed delivery notices do not go through
  the agent-channel license gate. The reserved Gear inbox resolves only an
  operator key (global or, when configured, the `GEAR_SITE_ID` site's AgentMail
  webhook key), never a key selected by arbitrary tenant settings. Verify the
  operator's signing configuration before rollout. Gear handlers, auth/billing
  messages, separate provider lifecycle webhooks and setup routes are not
  changed by this adapter. Separate endpoints are not attested by these checks.
- The legacy AgentMail workflow still acknowledges admission separately from
  workflow completion; it is not an exactly-once delivery receipt. No DB check
  can recall a provider operation already accepted. No live provider, key, or
  deployment was exercised by the offline suites.

Run `node node_modules/jest/bin/jest.js --config jest.legacy-agent-channels.config.js --runInBand`.
