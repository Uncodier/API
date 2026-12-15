# Central automatic outreach delivery

`POST /api/agents/tools/sendOutreachMessage`

```json
{ "site_id": "uuid", "message_id": "uuid" }
```

Uses normal API-tool middleware authentication (write scope), then `canAccessSite` and tenant-scoped message → conversation → lead resolution. Caller-supplied recipients, content, providers, and activity overrides are rejected. The queued assistant message must be `accepted` or `sending`.

Response is a raw object, not a `data` envelope:

```json
{ "success": false, "deferred": true, "reason": "daily_limit", "retryAt": "2026-09-30T06:00:00.000Z" }
```

Deferrals use HTTP 200 and must **not** invalidate recipient/contact information. Successful retries can return `alreadySent: true`. Malformed input uses 400, inaccessible site 403, missing/cross-tenant message 404.

## Policy and generation

Reads current `settings.activities.leads_initial_cold_outreach` or `leads_follow_up`. Explicit activation is required. Empty/missing selected accounts never imply automatic fallback. Segment scope is `leads.segment_id` membership, unless `all_segments === true`. Defaults: daily cap 30 (1–10000), unanswered cap 3 (1–100), follow-up JS weekdays `[2,3,4]`. Timezone: first `business_hours` array entry / object `timezone`, otherwise `America/Mexico_City`, matching Workflows. Invalid timezone/configuration fails closed.

Message provenance is `custom_data.outreach_activity`. Known historical workflow/source/follow-up markers are recognized conservatively. Invalid explicit provenance is not inferred. Managed generation accepts both top-level `outreach_activity` and `additionalData.outreach_activity`, loads the tenant lead instead of trusting `leadData`, validates policy/audience/history, restricts AI to selected channels (including Zavu-only sites), and persists trusted provenance in log messages. Existing interactive generation is unchanged.

Cold outreach requires no authentic user inbound; follow-up requires at least one. Internal/system/outbound records are excluded as replies. Unanswered count includes confirmed assistant sends since the latest user inbound across channels; provider IDs deduplicate tracking copies. Drafts do not count. Reaching the cap defers delivery; marking the lead cold after a reply window belongs to Workflows, not this endpoint.

## Account selection and dispatch

- `channel_accounts` is `Record<string, string[]>`, retaining empty `email` / `whatsapp` defaults. Keys must match `/^[a-z][a-z0-9_-]{0,63}$/`; prototype names and `audio` are rejected. Audio is a message format, not an account/channel.
- All connected unique `channels.connections` entries with matching `type`, a usable raw ID (1–200 characters, trimmed, no controls), and nonblank `zavu_sender_id` are eligible when explicitly selected. This includes SMS, Telegram, Messenger, Instagram, voice and custom safe channel names. Disabled entries, duplicate IDs and wrong-type selections fail closed. Existing legacy account IDs remain supported and cannot authorize another channel.
- Selected connected Zavu raw connection IDs resolve to the exact `zavu_sender_id`, never the generic first-channel lookup. Explicit disabled email-channel metadata vetoes eligibility. `from_address` display metadata is not required.
- Accounts are sorted; `SHA256(lead.id)` distributes leads deterministically. A previously confirmed selected account is sticky while still selected.
- SMTP and AgentMail call explicit provider services; no provider fallback. SMTP credentials are freshly resolved for the selected email, not cached/another token's account. AgentMail preserves central message metadata and uses the existing message for tracking.
- Legacy WhatsApp uses only the selected account's Twilio credentials. `agent_whatsapp` without its own credentials is unavailable. Outside 24 hours, an existing exact matching site/account template with live approved status is required. No template creation, similarity substitution, global MessagingService fallback, number-candidate fallback, or chunking is used. Missing approved template defers. Text over 1500 characters defers. Zavu enforces its provider channel/template requirements itself.

### Recipient helper contract (shared with Workflows)

`src/lib/services/outreach/recipients.ts` exports pure helpers:

```ts
resolveOutreachRecipient({ siteId, lead, channel, conversations? })
// { channel, recipient, source, conversationId? } | undefined
availableOutreachRecipients({ siteId, lead, channels, conversations? })
// Record<string, { channel, recipient, source, conversationId? }>
```

`source` is `lead_email`, `lead_phone`, `social_networks`, `conversation`, or `legacy_origin`. Pass **only server-loaded data**, never caller/model recipient overrides. `loadOutreachConversations(siteId, leadId)` loads paginated tenant/lead-scoped `id,site_id,lead_id,channel,custom_data` records. `selectedOutreachChannels(settings, policy)` exposes connected selected channels. Generation intersects these with the recipient map before any AI call; logging/extraction retains generic keys and never rewrites an inaccessible channel to email.

- Email uses valid `lead.email` only; SMS/WhatsApp/voice require E.164 `lead.phone` (no country-code guessing).
- Other channels first use an actual same-site, same-lead, same-channel conversation with explicit `custom_data.channel_user_id`, `chat_id`, `external_user_id`, `recipient_id`, `recipient`, `user_id`, `username`, `phone` or `phone_number`. Channel-specific `custom_data[channel]` / `custom_data.identities[channel]` records are also supported. Database conversation IDs, provider thread IDs and sender IDs are **not** recipient identities.
- Otherwise, use `lead.social_networks[channel]` as a bounded identity string or an object with the same identity keys (including `id`). Values must match `[a-zA-Z0-9_@.-]{1,128}` without `..`; URLs, whitespace/controls, telephone numbers prefixed with `+`, and cross-channel objects are refused.
- Historical webhook `lead.phone` used as platform ID is accepted only with exact matching `lead.origin`, a valid non-telephone identity and no social-comment ambiguity. No prefix stripping or `+52` corruption recovery is attempted.
- Public comments and Outstand metadata never establish direct Zavu chat reachability. If same-channel comments or lead `social_handle`/`social_network` metadata make a profile ambiguous, a known explicit direct conversation is required; its identity takes precedence.

New sends use `{site_id,message_id}`. Confirmed responses and central markers include optional `channel` / `recipient` for accurate workflow bookkeeping. Missing/unsafe recipient returns a deferral without fallback or deleting contact data.

### Voice and media

Voice is a call, **never** a generic text send. Generation/dispatch uses
`getVoiceCallEligibility` to block only explicit call opt-outs: `do_not_call === true`,
`voice_call_consent_status === 'revoked'`, or legacy `'denied'`. Absent, null,
unknown or unrecognized consent statuses and missing/invalid grant timestamps do
not block calls. No consent field is written or inferred by this eligibility check.
The legacy `denied` value appears in inbound/identity preservation fixtures and
remains an opt-out, even though the current `DbLead` type lists `revoked` instead.

`placeTrackedVoiceCall` rechecks the server-loaded tenant lead, matching phone and
call opt-outs. Optional `selectedConnectionId` / `selectedSenderId` must match one
currently connected site-owned voice connection. Existing callers omitting these
parameters retain their existing sender-selection behavior. Calls start only inside
the central daily/message/lead reservation, use tracked-call idempotency, and count
one accepted call as one contact attempt. Existing voice metadata, terminal webhook
status and transcript/duration fields are retained; ambiguous placement never
automatically retries. Missing/inaccessible leads, invalid/mismatched phones,
authorization, account checks and other outreach eligibility restrictions remain
unchanged. The transport reports `voice_call_opted_out`; recipient rejection in
central delivery reports `voice_recipient_ineligible`, replacing the old
consent-required deferral reasons.

This is separate from the live `IDENTIFY_LEAD` tool's explicit permission to
identify/store caller contact details, which remains required. Inbound linkage
does not grant consent or clear opt-outs. The admission change requires no schema
migration or consent backfill.

Saved `message_type`, `media_url`, `mime_type` and voice guidance survive generation/logging. Explicit image/video/audio/document messages use Zavu `messageType` / `content.mediaUrl` on the exact selected messaging account; legacy WhatsApp sends one native media URL inside its response window. Selected SMTP/AgentMail accounts receive attachment bytes through the existing bounded DNS-pinned downloader. SMS media, public-comment media, unsupported Instagram types and generic voice media defer. Native provider URLs use HTTPS/public-DNS validation without downloading; only email attachment preparation fetches bytes (20 MiB, 20 seconds, four HTTPS-only redirects). Zavu still validates channel/provider media capabilities. Closed-window WhatsApp media defers rather than substituting a text template. No new automatic TTS generation or audio account type is introduced. See `OUTBOUND_MEDIA.md`.

## Atomic limits, recovery, and operational trade-offs

The ledger uses existing `REDIS_CACHE_URL` or `REDIS_URL` infrastructure. Missing/unavailable Redis means **no send**. One Lua transaction reserves site/activity/local-day capacity, global message identity, and a per-lead lease across channels. No in-process counter fallback. Counters last three days; message/ambiguous lead leases do not expire automatically.

Before transport, a compare-and-set writes `custom_data.outreach_delivery` with `state: dispatching`, `attempt_id`, `activity`, `account_id`, `local_day`, `timezone`, `started_at`. A durable site/day reservation count seeds Redis after resets and is rechecked after claim. This guards against counter loss without a SQL function. Reservation counting intentionally includes blocked/uncertain attempts and may under-utilize the daily budget; it never refunds an ambiguous send. All writers must preserve this marker. Daily durable count queries are unindexed JSON lookups and may need indexing later for large tenants.

Transport is called once. Confirmed provider identity writes `state: sent`/`sent_at` and finalizes Redis. Any timeout/error/missing provider ID retains the durable marker and non-expiring lease. On a later call (at least one minute after the attempt began), the delivery-verification library selects the original provider adapter and reads the provider's history. Zavu messaging stores an attempt reference in message metadata (also used as its idempotency key); AgentMail stores it as a message label. An exact positive match finalizes that same attempt in DB and Redis without calling send again. `sent` here confirms provider submission; it does not imply inbox receipt.

The worker passes `verify_only: true` with `site_id` and `message_id` when checking a previously attempted message. This mode never reserves a slot or dispatches, even if the evidence disappears. The endpoint returns HTTP 200 for both outcomes:

- `success: false, deferred: true, reason: "delivery_uncertain", retryAt`: wait; for a durable attempt retry **verification only**. A fresh attempt gets at least one minute to finish. A missing record, transient lookup failure or pending exact record may be checked again within 24 hours of dispatch. Absence does not establish non-delivery.
- `success: false, deferred: false, reason: "delivery_unverified"`: stop. A legacy attempt without a pinned sender/provider/reference, unsupported transport, ambiguous record, exhausted verification window or incomplete scan cannot be automatically marked sent. The worker should persist `custom_data.status = "unverified"` only after a fresh guarded read matching `attemptId` (or `receiptFingerprint` for a receipt-only legacy row). Keep **all** receipt clues and `outreach_delivery.state = "dispatching"`; never release the lease or requeue a send. Provider results, when available, are in `verification`.

Only an exact positive provider match permits reconciliation to `sent`. A local receipt clue alone is never confirmation.

Deploy the canonical DB migration `20261127210000_outreach_history_page.sql` **before the API**. The service-only history RPC joins the lead's site-scoped conversations to their messages and reads up to 1,000 rows per ID cursor (requires the standard PostgREST row cap of at least 1,000). It uses the existing lead and conversation indexes. Generation and both delivery checks read fresh history; errors and histories at/above 20,000 rows block outreach rather than silently undercount. Do not fall back to the global messages scan. Recipient removal/unsubscribe/assignment/quarantine and inactive/segment/day changes defer without deleting contact data.

## Verification

```sh
node node_modules/jest/bin/jest.js --config jest.outreach.config.mjs --runInBand
```

Offline tests cover policy, mixed-channel concurrent capacity (including SMS/Telegram/voice), message and lead identity, Redis loss/unavailability, conservative ambiguity, exact provider dispatch/no fallback, selected SMTP tokens, Twilio single-message templates, media/voice metadata preservation, generic generation, persistence and route authorization. Related regression suites cover the actual voice-call service's selected sender and explicit opt-out enforcement, terminal callbacks, existing channel/audio delivery and safe URL validation. Lua execution is modeled as a serialized atomic command; no local Redis server was available. No external delivery, remote migration, production build, or deployment is performed.

Run `npm run test:voice` for tracked placement, lifecycle, webhook authentication,
and the unchanged caller-identification consent tests. Outreach regressions also
exercise absent/unknown consent, missing/invalid grant timestamps, DNC/revoked/legacy
denied opt-outs, and generation prompts that no longer require a consent grant.