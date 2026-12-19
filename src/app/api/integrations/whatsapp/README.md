# Legacy Meta Cloud API routes

`POST /api/integrations/whatsapp/send` and `.../agent` return `410 Gone` for
all plans. Neither had a site-bound outbound Meta credential. Do not substitute
a business account ID, conversation ID or environment sender. Use the existing
site-authorized delivery path with an explicitly licensed connection instead.
Gear, Twilio, Zavu and transaction/authentication notifications are separate.

The GET verification challenge remains. The POST callback validates Meta's
signature and bounds the body before accepting data. For message events, the
operator's **existing** `WHATSAPP_WEBHOOK_URL` must identify exactly one
`site_id`, its `WHATSAPP_PHONE_NUMBER_ID` must match the signed destination
number ID, and the query must agree with the configured site. They form a
single static deployment binding, not a multi-project registry. A request
cannot select a site or agent. Unbound/mismatched events do not consume a
claim. Installed environments without that binding must reconcile operator
configuration or stop using this adapter before cutover.

For an allowed default-channel project the adapter preserves inbound history
only: text or media-type marker, isolated by site, sender and contact, with the
existing durable provider claim. It does not execute an agent, transcribe,
fetch media, write assistant replies or send. A valid signature alone cannot
admit an active or expired raw Credits project. No denied history is stored by
this legacy callback. This is not the Zavu callback and is not a delivery receipt.

See the [legacy agent channel contract](../../../../../docs/LEGACY_AGENT_CHANNELS.md).
