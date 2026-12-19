import { supabaseAdmin } from "@/lib/database/supabase-server"
import { decryptToken } from "@/lib/utils/token-decryption"

const AGENTMAIL_WEBHOOK_USE_CASE = "webhook"

interface AgentMailWebhookCandidate {
  message?: {
    inbox_id?: unknown
  }
}

export interface AgentMailWebhookVerificationContext {
  secret: string | null | undefined
  siteId: string | null
}

function inboxIdFromUntrustedBody(rawBody: string): string | null {
  try {
    const payload = JSON.parse(rawBody) as AgentMailWebhookCandidate
    const inboxId = payload.message?.inbox_id
    if (typeof inboxId !== "string") return null

    const normalized = inboxId.trim()
    return normalized.length > 0 && normalized.length <= 320 ? normalized : null
  } catch {
    return null
  }
}

async function findSiteIdsByInboxPath(
  path: string,
  inboxId: string,
): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("settings")
    .select("site_id")
    .filter(path, "eq", inboxId)
    .limit(2)

  if (error) {
    console.error("[AgentMail] Failed to resolve webhook inbox owner")
    throw new Error('Could not resolve AgentMail inbox owner')
  }

  return (data || []).map(row => row.site_id)
}

export async function findAgentMailSiteIdByInbox(
  inboxId: string,
): Promise<string | null> {
  const owners = new Set((await Promise.all([
    findSiteIdsByInboxPath("channels->agent_email->>inbox_id", inboxId),
    findSiteIdsByInboxPath("channels->agent_email->data->>inbox_id", inboxId),
  ])).flat())
  if (owners.size > 1) throw new Error('Ambiguous AgentMail inbox owner')
  return owners.values().next().value ?? null
}

export async function resolveAgentMailWebhookVerificationContext(
  rawBody: string,
  fallbackSecret?: string,
): Promise<AgentMailWebhookVerificationContext> {
  const inboxId = inboxIdFromUntrustedBody(rawBody)
  if (!inboxId) return { secret: fallbackSecret, siteId: null }

  // The platform inbox never selects a signing secret from arbitrary tenant
  // settings, even if a site lists the reserved address. GEAR_SITE_ID, when
  // configured, is the operator's owner of this mailbox, not the email sender.
  const platform = inboxId.toLowerCase() === 'gear@makinari.email'
  const siteId = platform ? process.env.GEAR_SITE_ID || null : await findAgentMailSiteIdByInbox(inboxId)
  if (!siteId) return { secret: fallbackSecret, siteId: null }

  const { data, error } = await supabaseAdmin
    .from("site_secrets")
    .select("encrypted_value")
    .eq("site_id", siteId)
    .eq("provider", "agentmail")
    .eq("use_case", AGENTMAIL_WEBHOOK_USE_CASE)
    .is("instance_id", null)
    .maybeSingle()

  if (error) {
    console.error("[AgentMail] Failed to load the site webhook secret")
    return { secret: null, siteId }
  }
  if (!data?.encrypted_value) {
    return { secret: fallbackSecret, siteId }
  }

  return {
    secret: decryptToken(data.encrypted_value),
    siteId,
  }
}
