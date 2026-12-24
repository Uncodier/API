const ZAVU_API_BASE = "https://api.zavu.dev/v1";

export type ConnectionType = "whatsapp_waba" | "messenger";

export interface ZavuInvitation {
  id: string;
  url: string;
  token: string;
  status?: string;
  senderId?: string | null;
  connectedAccount?: unknown;
  failureReason?: string | null;
}

export const ZAVU_SENDER_MESSAGE_WEBHOOK_EVENTS = [
  "message.inbound",
  "conversation.new",
  "message.unsupported",
  "message.queued",
  "message.sent",
  "message.delivered",
  "message.read",
  "message.failed",
  "template.status_changed",
  "domain.verified",
  "domain.failed",
];

export const ZAVU_VOICE_WEBHOOK_EVENTS = [
  "call.initiated",
  "call.answered",
  "call.completed",
  "call.failed",
];

export const ZAVU_SENDER_WEBHOOK_EVENTS = [
  ...ZAVU_SENDER_MESSAGE_WEBHOOK_EVENTS,
  ...ZAVU_VOICE_WEBHOOK_EVENTS,
];

export const ZAVU_PROJECT_WEBHOOK_EVENTS = [
  "invitation.status_changed"
];

export function getZavuWebhookUrl(): string {
  return `${process.env.API_SERVER_URL || process.env.NEXT_PUBLIC_API_SERVER_URL}/api/integrations/zavu/webhook`;
}

function getApiKey(): string {
  const apiKey = process.env.ZAVUDEV_API_KEY;
  if (!apiKey) {
    throw new Error("Missing ZAVUDEV_API_KEY in environment variables");
  }
  return apiKey;
}

// Constructed only for a direct /messages POST refusal, never from a transport
// exception. Carry no provider prose, receipt, or raw details into routing.
export class ZavuWhatsAppChannelNotConnected extends Error {
  readonly status = 409;
  readonly code = "channel_not_connected";
  constructor() { super("Zavu: the selected WhatsApp channel is not connected."); }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// https://docs.zavu.dev/api-reference/send-a-message.md: 409 may ALSO be a
// MessageResponse replay. Only accept a pure Error with explicit code and
// details.channel; unknown keys/shapes could carry a placement or replay.
function isWhatsAppDisconnection(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const parts = [payload];
  if (isRecord(payload.error)) parts.push(payload.error);
  else if ("error" in payload && typeof payload.error !== "string") return false;

  const fields = ["code", "details", "channel", "message"];
  const envelope = [...fields, "error", "success"];
  if ("success" in payload && payload.success !== false) return false;
  for (const part of parts) {
    const allowed = part === payload ? envelope : fields;
    if (Object.keys(part).some(key => !allowed.includes(key))
      || ("message" in part && typeof part.message !== "string")
      || ("code" in part && part.code !== "channel_not_connected")
      || ("channel" in part && part.channel !== "whatsapp")) return false;
    if ("details" in part && (!isRecord(part.details) || part.details.channel !== "whatsapp"
      || Object.keys(part.details).length !== 1)) return false;
  }
  return parts.some(part => part.code === "channel_not_connected") && parts.some(part => "details" in part);
}

export async function zavuFetch<T>(
  path: string,
  init: RequestInit = {},
  options?: { silentStatuses?: readonly number[]; acceptMessageReplay?: boolean }
): Promise<T> {
  const messagePost = path === "/messages" && init.method === "POST";
  const url = `${ZAVU_API_BASE}${path}`;
  const response = await fetch(url, {
    ...init,
    ...(messagePost ? { redirect: "error" } : {}), // Don't replay a send on a redirect.
    headers: {
      Authorization: `Bearer ${getApiKey()}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });

  const text = await response.text();
  let payload: any = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { message: text };
  }

  // Zavu replays an existing message with HTTP 409 for an idempotent send.
  // Opt in only for message POSTs; other conflicts must still fail.
  const directMessageConflict = messagePost && response.status === 409
    && !response.redirected && (!response.url || response.url === url);
  const messageReplay = options?.acceptMessageReplay === true && directMessageConflict
    && typeof payload?.message?.id === "string" && payload.message.id.length > 0;
  if (!response.ok && !messageReplay) {
    if (!options?.silentStatuses?.includes(response.status)) {
      // Provider responses may echo credentials or email content. Log only the
      // operation and status, never the raw response/error body.
      console.error(`[Zavu API Error] ${init.method || "GET"} ${path} failed with status ${response.status}`);
    }
    if (directMessageConflict && isWhatsAppDisconnection(payload)) throw new ZavuWhatsAppChannelNotConnected();
    if (messagePost && response.status === 400) {
      const reason = isRecord(payload?.error) ? payload.error : payload;
      if (reason?.code === 'invalid_request'
        && reason.message === "Sandbox mode only supports WhatsApp. Cannot use channel 'email' without a configured sender.") {
        throw Object.assign(new Error('Zavu sandbox does not support email'), { status: 400, code: 'zavu_sandbox_email_unsupported' });
      }
    }
    const error = new Error(payload?.message || payload?.error || `Zavu API ${response.status}`);
    (error as any).status = response.status;
    (error as any).code = payload?.code || payload?.error?.code;
    throw error;
  }

  return payload as T;
}

function unwrapInvitation(payload: any): ZavuInvitation {
  const invitation = payload?.invitation || payload;
  if (!invitation?.id || !invitation?.url) {
    throw new Error("Zavu invitation response is missing id or url");
  }
  return invitation;
}

function unwrapSender(payload: any) {
  const sender = payload?.sender || payload;
  if (!sender?.id) {
    throw new Error("Zavu sender response is missing id");
  }
  return sender;
}

function unwrapEmailDomain(payload: any) {
  const domain = payload?.domain || payload;
  if (!domain?.id) {
    throw new Error("Zavu email domain response is missing id");
  }
  return domain;
}

export async function createPartnerInvitation(params: {
  clientName: string;
  clientEmail?: string;
  connectionType: ConnectionType;
  expiresInDays?: number;
}): Promise<ZavuInvitation> {
  const payload = await zavuFetch("/invitations", {
    method: "POST",
    body: JSON.stringify({
      clientName: params.clientName,
      clientEmail: params.clientEmail,
      connectionType: params.connectionType,
      expiresInDays: params.expiresInDays || 14,
    }),
  });
  return unwrapInvitation(payload);
}

export async function getInvitation(id: string): Promise<ZavuInvitation> {
  return unwrapInvitation(await zavuFetch(`/invitations/${id}`));
}

export async function cancelInvitation(id: string): Promise<void> {
  await zavuFetch(`/invitations/${id}/cancel`, { method: "POST" });
}

export function mapInvitationStatus(status: string | undefined): string {
  if (status === "completed") return "connected";
  return status || "pending";
}

function hasRequiredWebhookEvents(
  sender: any,
  requiredEvents: readonly string[]
): boolean {
  const events = sender?.webhook?.events;
  return Array.isArray(events)
    && requiredEvents.every((event) => events.includes(event));
}

function hasVoiceChannel(sender: any): boolean {
  return Array.isArray(sender?.channels) && sender.channels.includes("voice");
}

function senderWebhookConfiguration() {
  return {
    webhookUrl: getZavuWebhookUrl(),
    webhookEvents: ZAVU_SENDER_WEBHOOK_EVENTS,
    webhookActive: true,
    webhookSignatureVersion: "v1+v2",
  };
}

export function mergeSenderWebhook(created: any, patched: any) {
  const next = { ...created, ...patched };
  next.webhook = {
    ...(created?.webhook || {}),
    ...(patched?.webhook || {}),
    secret: patched?.webhook?.secret || created?.webhook?.secret,
    events: patched?.webhook?.events?.length
      ? patched.webhook.events
      : created?.webhook?.events || [],
  };
  return next;
}

export async function ensureSenderWebhook(
  senderId: string,
  options?: { includeVoiceEvents?: boolean }
) {
  const includeVoiceEvents = options?.includeVoiceEvents === true;
  const payload = await zavuFetch(`/senders/${encodeURIComponent(senderId)}`, {
    method: "PATCH",
    body: JSON.stringify(senderWebhookConfiguration()),
  });
  const sender = unwrapSender(payload);
  const requiredEvents = includeVoiceEvents || hasVoiceChannel(sender)
    ? ZAVU_SENDER_WEBHOOK_EVENTS
    : ZAVU_SENDER_MESSAGE_WEBHOOK_EVENTS;
  if (!hasRequiredWebhookEvents(sender, requiredEvents)) {
    throw new Error("Zavu sender required webhook events were not persisted");
  }
  return sender;
}

export async function regenerateSenderWebhookSecret(
  senderId: string
): Promise<string> {
  const payload = await zavuFetch<{ secret?: string }>(
    `/senders/${encodeURIComponent(senderId)}/webhook/secret`,
    { method: "POST" }
  );
  if (!payload.secret) {
    throw new Error("Zavu did not return the regenerated webhook secret");
  }
  return payload.secret;
}

export async function ensureVoiceSender(senderId: string): Promise<any> {
  const payload = await zavuFetch(`/senders/${encodeURIComponent(senderId)}`, {
    method: "PATCH",
    body: JSON.stringify({
      ...senderWebhookConfiguration(),
      enableVoice: true,
    }),
  });
  const sender = unwrapSender(payload);
  if (!hasVoiceChannel(sender)) {
    throw new Error("Zavu did not enable the Voice channel for the sender");
  }
  if (!hasRequiredWebhookEvents(sender, ZAVU_SENDER_WEBHOOK_EVENTS)) {
    throw new Error("Zavu sender required webhook events were not persisted");
  }
  return sender;
}

export async function ensureProjectWebhook() {
  const webhookUrl = getZavuWebhookUrl();
  const body = {
    url: webhookUrl,
    events: ZAVU_PROJECT_WEBHOOK_EVENTS,
    active: true,
  };

  try {
    const current = await zavuFetch<any>("/invitations/webhook");
    const webhook = current?.webhook || current;
    const events = webhook?.events || [];
    const alreadyConfigured =
      webhook?.url === webhookUrl &&
      webhook?.active !== false &&
      ZAVU_PROJECT_WEBHOOK_EVENTS.every((event) => events.includes(event));

    if (alreadyConfigured) {
      return current;
    }

    return zavuFetch("/invitations/webhook", {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  } catch (error: any) {
    if (error?.status && error.status !== 404) {
      console.warn("[Zavu] GET project webhook failed, trying POST:", error.message);
    }
    return zavuFetch("/invitations/webhook", {
      method: "POST",
      body: JSON.stringify({
        url: webhookUrl,
        events: ZAVU_PROJECT_WEBHOOK_EVENTS,
      }),
    });
  }
}

export async function attachSenderToAgent(senderId: string, requestedAgentId?: string) {
  const agentId = requestedAgentId || process.env.ZAVUDEV_AGENT_ID;
  if (!agentId) {
    console.warn("[Zavu] ZAVUDEV_AGENT_ID is not set; sender will not be attached to an agent");
    return null;
  }

  return zavuFetch(`/agents/${agentId}/senders`, {
    method: "POST",
    body: JSON.stringify({ senderId }),
  });
}

export async function detachSenderFromAgent(
  senderId: string,
  requestedAgentId?: string
) {
  const agentId = requestedAgentId || process.env.ZAVUDEV_AGENT_ID;
  if (!agentId) return null;

  try {
    return await zavuFetch(
      `/agents/${encodeURIComponent(agentId)}/senders/${encodeURIComponent(senderId)}`,
      { method: "DELETE" }
    );
  } catch (error: any) {
    if (error?.status === 404 || error?.status === 400) return null;
    throw error;
  }
}

// SENDER & CHANNELS
export async function createSender(params: {
  name: string;
  phoneNumber?: string;
  enableVoice?: boolean;
  enableSmsOneway?: boolean;
  emailAddress?: string;
  emailFromName?: string;
  emailDomainId?: string;
  emailReceivingEnabled?: boolean;
  setAsDefault?: boolean;
}, options?: { onCreated: (sender: any) => Promise<void> }): Promise<any> {
  const payload = await zavuFetch("/senders", {
    method: "POST",
    body: JSON.stringify({
      ...params,
      ...senderWebhookConfiguration(),
    }),
  });
  
  const created = unwrapSender(payload);
  // Persist the remote identity and one-time secret before a later PATCH can fail.
  await options?.onCreated(created);
  const patched = await ensureSenderWebhook(created.id, {
    includeVoiceEvents: params.enableVoice === true,
  });
  const sender = mergeSenderWebhook(created, patched);
  const requiredEvents = params.enableVoice || hasVoiceChannel(sender)
    ? ZAVU_SENDER_WEBHOOK_EVENTS
    : ZAVU_SENDER_MESSAGE_WEBHOOK_EVENTS;

  if (!hasRequiredWebhookEvents(sender, requiredEvents)) {
    throw new Error("Zavu sender required webhook events were not persisted");
  }

  return sender;
}

export async function createVoiceSender(params: {
  name: string;
  phoneNumber: string;
}): Promise<any> {
  const sender = await createSender({
    ...params,
  });
  return sender;
}

export async function updateSender(senderId: string, params: {
  emailAddress?: string;
  emailFromName?: string;
  emailReceivingEnabled?: boolean;
  enableVoice?: boolean;
  enableSmsOneway?: boolean;
}): Promise<any> {
  return unwrapSender(await zavuFetch(`/senders/${encodeURIComponent(senderId)}`, {
    method: "PATCH",
    body: JSON.stringify(params),
  }));
}

export async function activateSenderChannel(
  senderId: string,
  channel: "whatsapp" | "telegram" | "instagram" | "messenger" | "email"
): Promise<any> {
  return zavuFetch(
    `/senders/${encodeURIComponent(senderId)}/channels/${channel}/activate`,
    { method: "POST" }
  );
}

export async function deleteSender(senderId: string): Promise<void> {
  await zavuFetch(`/senders/${senderId}`, { method: "DELETE" });
}


export async function searchAvailableNumbers(params: { countryCode: string, areaCode?: string, capabilities?: string[] }): Promise<any> {
  const query = new URLSearchParams({ countryCode: params.countryCode });
  if (params.areaCode) query.append("areaCode", params.areaCode);
  if (params.capabilities) {
    for (const cap of params.capabilities) {
      query.append("capabilities", cap);
    }
  }
  return zavuFetch(`/phone-numbers/available?${query.toString()}`);
}


export async function getOwnedNumbers(): Promise<any> {
  return zavuFetch("/phone-numbers");
}

export async function purchaseNumber(phoneNumber: string): Promise<any> {
  return zavuFetch("/phone-numbers", {
    method: "POST",
    body: JSON.stringify({ phoneNumber }),
  });
}

export async function releaseNumber(phoneNumber: string): Promise<any> {
  const allNumbers = await getOwnedNumbers();
  const list = allNumbers?.items || allNumbers?.results || (Array.isArray(allNumbers) ? allNumbers : []);
  const phoneObj = list.find((n: any) => n.phoneNumber === phoneNumber);
  
  if (!phoneObj || !phoneObj.id) {
    throw new Error(`Phone number ${phoneNumber} not found in owned numbers`);
  }

  return zavuFetch(`/phone-numbers/${phoneObj.id}`, {
    method: "DELETE"
  });
}

export async function assignNumberToSender(senderId: string, phoneNumber: string, retries = 3): Promise<any> {
  for (let i = 0; i < retries; i++) {
    const allNumbers = await getOwnedNumbers();
    const list = allNumbers?.items || allNumbers?.results || (Array.isArray(allNumbers) ? allNumbers : []);
    const phoneObj = list.find((n: any) => n.phoneNumber === phoneNumber);
    
    if (phoneObj && phoneObj.id) {
      return assignPhoneNumberToSender(phoneObj.id, senderId);
    }
    // Wait 1 second before retrying to account for potential API replication delay
    if (i < retries - 1) {
      await new Promise(res => setTimeout(res, 1000));
    }
  }

  throw new Error(`Phone number ${phoneNumber} not found in owned numbers to assign`);
}

export async function assignPhoneNumberToSender(
  phoneNumberId: string,
  senderId: string
): Promise<any> {
  return zavuFetch(`/phone-numbers/${encodeURIComponent(phoneNumberId)}`, {
    method: "PATCH",
    body: JSON.stringify({ senderId }),
  });
}

export async function connectTelegram(senderId: string, botToken: string): Promise<any> {
  return zavuFetch(`/senders/${senderId}/telegram`, {
    method: "POST",
    body: JSON.stringify({ botToken }),
  });
}

// EMAIL DOMAINS
export async function addEmailDomain(domain: string): Promise<any> {
  return unwrapEmailDomain(
    await zavuFetch("/email-domains", {
      method: "POST",
      body: JSON.stringify({ domain }),
    })
  );
}

export async function getEmailDomain(domainId: string): Promise<any> {
  return unwrapEmailDomain(
    await zavuFetch(`/email-domains/${domainId}`, {
      method: "GET",
    })
  );
}

export async function verifyEmailDomain(domainId: string): Promise<any> {
  const payload = await zavuFetch(`/email-domains/${domainId}/verify`, {
    method: "POST",
  });
  try {
    return unwrapEmailDomain(payload);
  } catch {
    return getEmailDomain(domainId);
  }
}

export { sendChannelMessage, type ZavuEmailAttachment } from "./message-client";
