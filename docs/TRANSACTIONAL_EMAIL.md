# Transactional email: Zavu / SendGrid

The existing `SendGridService` / `sendGridService` names are retained as a
compatibility facade. Every current consumer of that facade (including Supabase
Auth, visitor verification, invitations, billing and notifications) selects its
transport through the server-only `TRANSACTIONAL_EMAIL_PROVIDER` variable.
System notifications also dispatch directly through this facade, not through
AgentMail first. Harness support preflight validates the selected provider's
configuration; a Zavu-only deployment does not require `SENDGRID_API_KEY`.
SMTP/AgentMail lead and conversation transports are not changed.

## Configuration

In the repository-root `.env.local`, or the deployment's secret/environment store:

```dotenv
TRANSACTIONAL_EMAIL_PROVIDER=zavu
TRANSACTIONAL_EMAIL_FROM_EMAIL=hi@makinari.email
TRANSACTIONAL_EMAIL_FROM_NAME=Makinari
```

Use a **live** `ZAVUDEV_API_KEY` for the project owning the verified email sender.
[Sandbox keys](https://www.zavu.dev/docs/authentication) can read the sender and
domain but cannot send email. `zavu_sandbox_email_unsupported` at `configuration`
means a test key was detected; at `dispatch` it means Zavu explicitly reported
sandbox mode. Other HTTP 400 responses do not establish sandbox mode.
Update the server secret in the deployment environment
and redeploy. The key is shared with other channels; confirm live traffic is intended.

Zavu also requires `TRANSACTIONAL_EMAIL_ZAVU_SITE_ID` and
`TRANSACTIONAL_EMAIL_ZAVU_CONNECTION_ID` pointing to the operator-owned site's
existing email connection. `TRANSACTIONAL_EMAIL_ZAVU_SENDER_ID` is an optional
additional pin against replacing that connection's sender. Keep credentials in
the private environment store; never commit `.env.local`.

The resolver requires exactly one matching connection, type `email`, status
`connected`, and the configured address. Before dispatch, it reads the live
sender and domain from Zavu, checking email activation, matching IDs/address and
verified domain. Caller `from`, `siteId` or custom metadata cannot select a
different sender. Sending does not require changing MX or enabling reception.
The sender's existing configured display name is used; the environment name
documents the expected Zavu display name, not a per-message mutation of the sender.

## Switching back

Set `TRANSACTIONAL_EMAIL_PROVIDER=sendgrid`, retain `SENDGRID_API_KEY`, and restart
the application/redeploy. An omitted provider defaults to SendGrid; an invalid
value fails closed. SendGrid preserves its historical per-call `from` overrides
and `SENDGRID_FROM_*` defaults, ignoring the Zavu address variables. Changing
the provider alone restores that existing configuration; no additional sender
verification or clearing Zavu variables is required.

Updating a local env file does not update Vercel/other deployed environments.
There is no automatic provider fallback: a timeout may mean the provider already
accepted the message, so sending via another provider could duplicate it.

## Contract and differences

- Zavu receives `channel=email`, `Zavu-Sender`, subject, HTML and plain text.
  HTML-only callers get a text fallback with link targets preserved.
- `replyTo`, categories/custom arguments as metadata, and base64 attachments
  are supported. MIME type/CID are mapped to `content_type`/`content_id`.
  Inline attachments require a CID; limits are 50 files and 40 MiB total.
- CC/BCC, SendGrid dynamic templates and scheduled `sendAt` fail before any
  Zavu dispatch instead of being silently dropped. They remain available with
  the SendGrid provider.
- Recipient arrays are deduplicated and dispatched individually; inspect
  `recipientResults` for partial success. A batch has no fabricated message ID.
- `success` means accepted (`queued`, `sending`, `sent`, `delivered`, `read`),
  **not inbox delivery**. Unknown states/missing IDs are not success.
- Zavu HTTP 409 idempotency responses replay the existing message. Only message
  POSTs with an idempotency key accept this replay; other 409s still fail.
- Supply a stable server-side `idempotencyKey` to retry a logical operation.
  The outgoing key binds that operation to sender, recipient and content.
  Without one, each call is a new operation. There are no automatic retries.
- The Auth hook derives a hashed identity from its verified webhook event and
  auth payload. Both secure-email-change sends share a four-second overall hook
  deadline. Locale lookups have a 500ms budget and default to English if stalled;
  their queries receive cancellation. A stalled provider/body read is also
  bounded. SendGrid requests already accepted/in flight cannot be canceled by
  its SDK; a timeout is uncertain and never triggers a fallback or retry.
  Keys/logs/metadata do not expose OTPs or confirmation tokens.

## Operational limitations

On Vercel, configure all required variables for **Production** and redeploy:
`TRANSACTIONAL_EMAIL_PROVIDER`, `TRANSACTIONAL_EMAIL_FROM_EMAIL`,
`TRANSACTIONAL_EMAIL_ZAVU_SITE_ID`, `TRANSACTIONAL_EMAIL_ZAVU_CONNECTION_ID`,
`ZAVUDEV_API_KEY`, plus the existing Supabase server configuration and
`SEND_EMAIL_HOOK_SECRET`. `.env.local` is ignored by Git and is not uploaded.

Auth failure logs include safe `provider`, `action`, `stage`, `code` and optional
`httpStatus` / missing variable names. An immediate 500 without outgoing requests
can be `missing_configuration` / `invalid_request`; use the diagnostic rather
than assuming a timeout. Never log or paste recovery payloads, OTPs or URLs.

The general facade is synchronous. Only web documents and bookings with a
server-verified document context use the queue below. General notification
caller retries without a stable key are not deduplicated automatically.

## Web document and booking outbox

1. Apply [the forward migration](../supabase/migrations/20261222210000_web_email_delivery.sql)
   to the shared database via the approved process. No automatic backfill.
2. Configure the Zavu settings above including the sender ID (required here),
   `ENCRYPTION_KEY` (at least 32 bytes), `CRON_SECRET`, and webhook signing.
   Do not rotate encryption keys or sender pins while jobs are waiting. For
   dedicated auth, provision the same `TRANSACTIONAL_EMAIL_SERVICE_KEY` in the
   web and API private environment stores. When absent, both default to the
   canonical service credential. A configured key replaces it on this route only.
   Deploy API before web; coordinate credential cutover to avoid a mixed-key window.
3. Verify authenticated `GET /api/internal/transactional-email` from the web
   environment before enabling traffic. 200 verifies auth/configuration and a
   queue read, not a provider send. Check the web-mail cron and signed Zavu events.
4. POST with context returns 202 and the operation ID only after durable admission.
   The credential authorizes a trusted renderer, not browser traffic. The web
   verifies actor, RLS and location update access or uses the newly booked task.
   Context-free requests retain synchronous behavior for old clients.

The sealed envelope is cleared on the single atomic dispatch claim. Next `after`
dispatches normally; the authenticated minute worker recovers only unclaimed jobs
(two per tick, no dispatch after 15 minutes). A process lost after claim may leave
an unsent operation requiring review. Never reset a claim. Technical records retain
recipient hashes, provider IDs and state history until site deletion. The browser
can only read document status under RLS; no public booking receipt reads.

Each recipient has a separate receipt. Provider acceptance stamps document audit
fields; `sent` and `delivered` are distinct. Verified callbacks or read-only
lookups can recover from a lost acknowledgement. The worker checks up to 12
receipts per minute at roughly 30s, 2m, 5m, 15m, then 1h and 24h (plus scheduler
latency). With no provider ID it matches only the latest 100 email messages by
operation metadata, sender and recipient. No match is not proof of failure.
Unresolved jobs require review; only evidence can release the pending duplicate
guard. Transient recipient failures permit a deliberate new send, not blind replay.
Tune alert routing on `Web email incident` and `notifications_email` telemetry;
Redis groups each category for 15 minutes when available. Do not route outages
exclusively through the failing email service. Document failures create one
in-app notification for the initiating user. Booking failures never cancel a meeting.

Offline validation: `npm run test:transactional-email` and
`node --test supabase/tests/web-email-delivery.test.mjs`.

Keep transactional traffic isolated from cold outreach. Zavu can hold messages
for risk review or suspend sending; a separate sender alone does not prove
account/project isolation. Monitor balance, bounce rate, latency and delivery,
especially OTP expiration, before removing the backup provider.

## Validation

`npm run test:transactional-email` runs offline mocked transport, sender binding,
provider compatibility, replay, batch/error and signed Auth-hook tests. It does
not load `.env.local`, contact providers or send real email.

References:
- [Zavu message contract](https://docs.zavu.dev/api-reference/send-a-message)
- [Zavu email setup](https://docs.zavu.dev/guides/email/setup)
- [Supabase Auth hooks and deadlines](https://supabase.com/docs/guides/auth/auth-hooks)
