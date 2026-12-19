# Project channel setup admission

This applies to legacy project-wide AgentMail and WhatsApp configuration, not Web chat or explicitly licensed agent connections. The UI can guide a user, but only the live server-side license projection authorizes setup. Install the `get_site_licensed_resources` projection with `legacy_channels_allowed` **before** rolling out these routes. Missing policy, a lookup failure, or a raw Credits Monthly binding (including an expired one) must not create a provider resource or queue a setup task.

## Callers

- The market-fit `/api/whatsapp-setup` handler requires a signed-in site manager with unrestricted location access. Its task uses the authorized site ID and database name.
- The API's `POST /api/agents/tools/configureEmail`, `.../configureWhatsApp`, `/api/integrations/agentmail/inboxes`, and `/api/integrations/agentmail/domains/create-domain` require a user bearer token, JSON, and `site_id`. The settings form's `/api/integrations/agentmail/inbox/create` keeps its existing `siteId` field. The raw inbox endpoint now requires a specific `domain` and `username`; a provider-assigned anonymous address is not accepted. Caller-supplied identity or `client_id` is not accepted. Site membership/management and default-channel eligibility are checked before provider operations. API keys and middleware identity headers are not user proof.
- Assistant configuration is available only from an authenticated interactive project conversation, with the host-bound user and site checked at execution. Background jobs, Gear and anonymous tool calls cannot provision project defaults.

## Existing and new AgentMail resources

A manager of one project is not a manager of every resource under the shared AgentMail provider key. The server sets an opaque provider `client_id` on newly created domains/inboxes; it is bound to the exact site, resource kind and domain/address. Success requires the provider to return both the expected resource ID and the expected `client_id`. The shared `makinari.email` domain can be used to create new inboxes but is not a project's domain to verify or inspect.

For enabled projects, new custom-domain setup, DNS inspection and verification, repeat inbox setup under that domain, and deletion of bound inboxes via the assistant configuration tool remain available. A custom domain must either be confirmed as freshly created for that project or have a matching binding on the provider record. The configure tool does not perform provider-global existence searches. These checks do not transfer resource ownership.

Historical resources with absent, user-supplied or plain site-ID `client_id`s are **not** automatically adopted, even if site settings list them. Such inboxes/domains can continue their existing delivery; these provisioning paths refuse to manage them. A provider key rotation also invalidates earlier bindings. Before rollout or rotation, inventory affected legacy settings and provider resources, establish site ownership independently (including DNS control for custom domains), and plan a support-assisted reconfiguration. Use a newly provisioned address/domain when appropriate; do not delete a live resource or overwrite its settings to force a binding. If recreation is not acceptable, leave the resource unchanged pending a separately reviewed ownership migration. No backfill or destructive provider action is included here.

The standalone legacy AgentMail verify/zone-file/delete HTTP handlers and all delivery/webhook paths are separate surfaces, not authorized or attested by these provisioning checks. Restrict those utilities to trusted traffic until their independent ownership review is complete.
