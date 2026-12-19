import { NextRequest } from "next/server"
import { randomBytes } from "node:crypto"

const mockResolveVerificationContext = jest.fn()
const mockVerifySvixWebhook = jest.fn()
const mockTelemetry = jest.fn()
const mockLookup = jest.fn()
const mockFrom = jest.fn()
const mockInbox = jest.fn()
const mockRefresh = jest.fn()
const mockGear = jest.fn()
const mockStart = jest.fn()
jest.mock('@/app/api/agents/gear/email/handler', () => ({ handleGearEmailWebhook: mockGear }))
jest.mock('@/lib/billing/default-channels', () => ({ requireDefaultChannels: jest.fn() }))
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: {} }))
jest.mock('@/lib/integrations/agentmail/site-inbox', () => ({ requireSiteAgentInbox: mockInbox, projectedAgentInbox: mockRefresh }))
jest.mock('@/lib/services/email/EmailTextExtractorService', () => ({ EmailTextExtractorService: {
  extractEmailTextAsync: jest.fn(() => ({ extractedText: 'Hello' })),
} }))
import { ResourceLicenseError } from '@/lib/billing/licensed-resources'
const mockDeliveryNotice = jest.fn()
jest.mock("@/lib/services/email/provider-delivery-notice", () => ({ handleProviderDeliveryNotice: mockDeliveryNotice }))
jest.mock("@/lib/status/telemetry", () => ({ recordTelemetry: mockTelemetry }))

jest.mock("@/lib/integrations/agentmail/site-webhook-secret", () => ({
  resolveAgentMailWebhookVerificationContext: mockResolveVerificationContext,
}))

jest.mock("@/lib/integrations/agentmail/svix-verification", () => ({
  verifySvixWebhook: mockVerifySvixWebhook,
}))

jest.mock("@/lib/database/supabase-server", () => ({
  supabaseAdmin: { from: (...args: any[]) => mockFrom(...args) },
}))

jest.mock("@/lib/services/workflow-service", () => ({
  WorkflowService: { getInstance: () => ({ customerSupportMessage: mockStart }) },
}))

jest.mock("@/lib/services/conversation-service", () => ({
  ConversationService: { findExistingConversation: jest.fn() },
}))

import { POST } from "../route"

function requestWith(body: unknown) {
  return new NextRequest(
    "https://backend.example.com/api/integrations/agentmail/webhook/message-received",
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  )
}

describe("AgentMail message.received webhook verification", () => {
  beforeEach(() => {
    jest.resetAllMocks()
    mockInbox.mockResolvedValue('support@example.org')
    mockRefresh.mockResolvedValue('support@example.org')
    mockFrom.mockImplementation((table: string) => {
      const query = { select: () => query, eq: () => query, limit: mockLookup, single: async () => ({ data: { user_id: 'actor' } }) }
      if (!['messages','sites'].includes(table)) throw new Error('Unexpected table')
      return query
    })
    mockLookup.mockResolvedValue({ data: [] })
    mockStart.mockResolvedValue({ success: true })
    mockDeliveryNotice.mockResolvedValue(false)
    mockTelemetry.mockResolvedValue(undefined)
  })

  it("verifies the request with the site-specific secret", async () => {
    const secret = randomBytes(32).toString('hex')
    mockResolveVerificationContext.mockResolvedValue({
      secret,
      siteId: "site-1",
    })
    mockVerifySvixWebhook.mockResolvedValue(null)
    const request = requestWith({
      type: "event",
      event_type: "message.received",
      message: { inbox_id: "support@example.com" },
    })

    const response = await POST(request)

    expect(response.status).toBe(401)
    expect(mockVerifySvixWebhook).toHaveBeenCalledWith(
      expect.stringContaining("support@example.com"),
      secret,
    )
    expect(mockTelemetry).not.toHaveBeenCalled()
    expect(mockDeliveryNotice).not.toHaveBeenCalled()
  })

  it("fails closed when a stored secret cannot be loaded", async () => {
    mockResolveVerificationContext.mockResolvedValue({
      secret: null,
      siteId: "site-1",
    })

    const response = await POST(requestWith({
      type: "event",
      event_type: "message.received",
      message: { inbox_id: "support@example.com" },
    }))

    expect(response.status).toBe(503)
    expect(mockVerifySvixWebhook).not.toHaveBeenCalled()
    expect(mockTelemetry).not.toHaveBeenCalled()
  })

  it("records only authenticated acknowledgements, not invalid signatures", async () => {
    mockResolveVerificationContext.mockResolvedValue({ secret: randomBytes(32).toString('hex'), siteId: 'site-1' })
    mockVerifySvixWebhook.mockResolvedValue({ type: 'event', event_type: 'message.received', message: { message_id: 'message-1', inbox_id: 'support@example.org' } })
    mockLookup.mockResolvedValue({ data: [{ id: 'existing-message' }] })
    const response = await POST(requestWith({}))
    expect(response.status).toBe(200)
    expect(mockDeliveryNotice).toHaveBeenCalledTimes(1)
    expect(mockLookup).toHaveBeenCalledTimes(1)
    expect(mockTelemetry).toHaveBeenCalledWith('integrations_agentmail', 'up', 'Authenticated AgentMail duplicate acknowledged', expect.any(Number))
  })

  it.each(['site-1', null])('consumes a signed DSN with exact site %s before Gear, domain fallback or chat', async siteId => {
    const message = {
      inbox_id: 'gear@makinari.email', message_id: 'message-1', site_id: 'wrong-site',
      from: 'Mail Delivery System <mailer-daemon@amazonses.com>', subject: 'Undelivered mail',
      text: 'Final-Recipient: rfc822; failed@example.org\nAction: failed\nStatus: 5.1.1',
    }
    const event = { type: 'event', event_type: 'message.received', event_id: 'event-1', message }
    mockResolveVerificationContext.mockResolvedValue({ secret: randomBytes(32).toString('hex'), siteId })
    mockVerifySvixWebhook.mockResolvedValue(event)
    mockDeliveryNotice.mockResolvedValue(true)

    const response = await POST(requestWith(event))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ handled_by: 'delivery_notice' })
    expect(mockDeliveryNotice).toHaveBeenCalledWith({ siteId, provider: 'agentmail', eventId: 'event-1',
      from: message.from, subject: message.subject, text: message.text })
    expect(mockLookup).not.toHaveBeenCalled()
  })

  it("records a processing failure only after signature and payload validation", async () => {
    mockResolveVerificationContext.mockResolvedValue({ secret: randomBytes(32).toString('hex'), siteId: 'site-1' })
    mockVerifySvixWebhook.mockResolvedValue({ type: 'event', event_type: 'message.received', message: { message_id: 'message-1', inbox_id: 'support@example.org' } })
    mockLookup.mockRejectedValue(new Error('Synthetic storage failure'))
    expect((await POST(requestWith({}))).status).toBe(500)
    expect(mockTelemetry).toHaveBeenCalledWith('integrations_agentmail', 'down', 'Authenticated AgentMail webhook processing failed', expect.any(Number))
  })

  it.each([403, 503])('denies a verified but unlicensed/unavailable legacy inbox before tenant I/O (%d)', async status => {
    mockResolveVerificationContext.mockResolvedValue({ secret: randomBytes(32).toString('hex'), siteId: 'site-1' })
    mockVerifySvixWebhook.mockResolvedValue({ type: 'event', event_type: 'message.received', message: { message_id: 'id', inbox_id: 'support@example.org' } })
    mockInbox.mockRejectedValue(new ResourceLicenseError(status))
    expect((await POST(requestWith({}))).status).toBe(status)
    expect(mockFrom).not.toHaveBeenCalled()
    expect(mockStart).not.toHaveBeenCalled()
  })

  it('never guesses a project from a domain, sender or payload site', async () => {
    mockResolveVerificationContext.mockResolvedValue({ secret: randomBytes(32).toString('hex'), siteId: null })
    mockVerifySvixWebhook.mockResolvedValue({ type: 'event', event_type: 'message.received', message: { message_id: 'id', inbox_id: 'unmapped@example.org', site_id: 'wrong' } })
    expect((await POST(requestWith({}))).status).toBe(403)
    expect(mockFrom).not.toHaveBeenCalled()
    expect(mockInbox).not.toHaveBeenCalled()
  })

  it('keeps authenticated shared Gear ingress separate from site agent licensing', async () => {
    mockResolveVerificationContext.mockResolvedValue({ secret: randomBytes(32).toString('hex'), siteId: null })
    mockVerifySvixWebhook.mockResolvedValue({ type: 'event', event_type: 'message.received', message: { message_id: 'id', inbox_id: 'gear@makinari.email', from: 'visitor@example.org' } })
    expect((await POST(requestWith({}))).status).toBe(200)
    expect(mockGear).toHaveBeenCalledTimes(1)
    expect(mockInbox).not.toHaveBeenCalled()
    expect(mockFrom).not.toHaveBeenCalled()
  })

  it('admits only the bound legacy inbox and rechecks the license at workflow start', async () => {
    mockResolveVerificationContext.mockResolvedValue({ secret: randomBytes(32).toString('hex'), siteId: 'site-1' })
    mockVerifySvixWebhook.mockResolvedValue({ type: 'event', event_type: 'message.received', message: { message_id: 'id', inbox_id: 'support@example.org', text: 'Hello', site_id: 'wrong' } })
    mockRefresh.mockRejectedValueOnce(new ResourceLicenseError(403))
    expect((await POST(requestWith({}))).status).toBe(403)
    expect(mockStart).not.toHaveBeenCalled()
    expect((await POST(requestWith({}))).status).toBe(200)
    expect(mockInbox).toHaveBeenCalledWith('site-1','support@example.org')
    expect(mockStart).toHaveBeenCalledWith(expect.objectContaining({site_id: 'site-1', userId: 'actor'}), expect.anything())
  })
})
