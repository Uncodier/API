import { NextRequest } from 'next/server'

const mockVerify = jest.fn()
const mockInboxOwner = jest.fn()
const mockDeliveryNotice = jest.fn()
const mockFindMessage = jest.fn()
const mockUpdateMessage = jest.fn()

jest.mock('@/lib/integrations/agentmail/svix-verification', () => ({ verifySvixWebhook: mockVerify }))
jest.mock('@/lib/integrations/agentmail/site-webhook-secret', () => ({ findAgentMailSiteIdByInbox: mockInboxOwner }))
jest.mock('@/lib/services/email/provider-delivery-notice', () => ({ handleProviderDeliveryNotice: mockDeliveryNotice }))
jest.mock('@/lib/integrations/agentmail/message-updater', () => ({
  findMessageWithFallback: mockFindMessage, updateMessageWithAgentMailEvent: mockUpdateMessage,
}))

import { POST } from '../route'

const event = {
  type: 'event', event_type: 'message.bounced', event_id: 'e-1', site_id: 'untrusted-site',
  bounce: {
    inbox_id: 'sending-inbox', message_id: 'msg-1', type: 'Permanent', sub_type: 'General',
    recipients: [
      { address: 'failed@example.org', status: 'bounced' },
      { address: 'invalid@example.org', status: '5.1.1' },
      { address: 'delayed@example.org', status: '4.2.2' },
      { address: 'policy@example.org', status: '5.7.1' },
      { address: 'unknown-cause@example.org', status: '550' },
      { address: 'ok@example.org', status: 'delivered' },
      { address: 'unknown@example.org' },
    ],
  },
}

function post(payload: unknown) {
  return POST(new NextRequest('https://example.org/webhook', { method: 'POST', body: JSON.stringify(payload) }))
}

beforeEach(() => {
  jest.resetAllMocks()
  mockVerify.mockImplementation(async (body: string) => JSON.parse(body))
  mockInboxOwner.mockResolvedValue('verified-site')
  mockDeliveryNotice.mockResolvedValue(true)
  mockFindMessage.mockResolvedValue(null)
})

it('handles only explicit permanent failed recipients even without a tracking message', async () => {
  const response = await post(event)
  expect(response.status).toBe(200)
  expect(mockInboxOwner).toHaveBeenCalledWith('sending-inbox')
  expect(mockDeliveryNotice).toHaveBeenCalledWith({ siteId: 'verified-site', provider: 'agentmail', eventId: 'e-1',
    permanentRecipients: ['failed@example.org', 'invalid@example.org'] })
})

it.each(['Transient', 'Undetermined'])('preserves tracking but does not suppress for %s bounces', async type => {
  mockFindMessage.mockResolvedValue({ id: 'tracker' })
  mockUpdateMessage.mockResolvedValue({ success: true })
  expect((await post({ ...event, bounce: { ...event.bounce, type } })).status).toBe(200)
  expect(mockDeliveryNotice).not.toHaveBeenCalled()
  expect(mockUpdateMessage).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'tracker', status: 'bounced' }))
})

it('does not infer failed addresses from message.to or a tracker', async () => {
  expect((await post({ ...event, bounce: undefined, message: { inbox_id: 'sending-inbox', message_id: 'msg-1',
    to: ['not-evidence@example.org'], bounce_reason: 'Permanent' } })).status).toBe(200)
  expect(mockDeliveryNotice).not.toHaveBeenCalled()
})

it.each(['Suppressed', 'OnAccountSuppressionList', 'ContentRejected', 'Unknown', undefined])(
  'does not invalidate from a non-mailbox or missing bounce subtype (%s)', async sub_type => {
    expect((await post({ ...event, bounce: { ...event.bounce, sub_type } })).status).toBe(200)
    expect(mockDeliveryNotice).not.toHaveBeenCalled()
  },
)

it('does not mutate leads for an unmapped inbox', async () => {
  mockInboxOwner.mockResolvedValue(null)
  expect((await post(event)).status).toBe(200)
  expect(mockDeliveryNotice).not.toHaveBeenCalled()
})

it('returns a retryable failure rather than acknowledging a lost permanent notice', async () => {
  mockDeliveryNotice.mockRejectedValue(new Error('Synthetic storage failure'))
  expect((await post(event)).status).toBe(500)
  expect(mockFindMessage).not.toHaveBeenCalled()
})

it('does not acknowledge owner lookup errors as unmapped inboxes', async () => {
  mockInboxOwner.mockRejectedValue(new Error('Synthetic storage failure'))
  expect((await post(event)).status).toBe(500)
  expect(mockDeliveryNotice).not.toHaveBeenCalled()
})

it('rejects unverified events before resolving an owner or processing recipients', async () => {
  mockVerify.mockResolvedValue(null)
  expect((await post(event)).status).toBe(401)
  expect(mockInboxOwner).not.toHaveBeenCalled()
  expect(mockDeliveryNotice).not.toHaveBeenCalled()
  expect(mockFindMessage).not.toHaveBeenCalled()
})