import { randomBytes } from 'node:crypto'

const mockFrom = jest.fn()
const mockDecryptToken = jest.fn()

jest.mock("@/lib/database/supabase-server", () => ({
  supabaseAdmin: { from: mockFrom },
}))

jest.mock("@/lib/utils/token-decryption", () => ({
  decryptToken: mockDecryptToken,
}))

import { resolveAgentMailWebhookVerificationContext } from "../site-webhook-secret"

function queryReturning(result: unknown) {
  const query = {
    select: jest.fn(),
    filter: jest.fn(),
    limit: jest.fn().mockResolvedValue(result),
    maybeSingle: jest.fn().mockResolvedValue(result),
    eq: jest.fn(),
    is: jest.fn(),
  }
  query.select.mockReturnValue(query)
  query.filter.mockReturnValue(query)
  query.eq.mockReturnValue(query)
  query.is.mockReturnValue(query)
  return query
}

const inboxEvent = JSON.stringify({ message: { inbox_id: 'support@example.org' } })

function mockInboxSites(firstPath: string[], secondPath: string[]) {
  for (const owners of [firstPath, secondPath]) {
    mockFrom.mockReturnValueOnce(queryReturning({ data: owners.map(site_id => ({ site_id })), error: null }))
  }
}

describe("resolveAgentMailWebhookVerificationContext", () => {
  beforeEach(() => {
    jest.resetAllMocks()
  })

  it("uses the site webhook secret associated with the inbox", async () => {
    const siteSecret = randomBytes(32).toString('base64')
    mockInboxSites(['site-1'], ['site-1'])
    mockFrom
      .mockReturnValueOnce(queryReturning({
        data: { encrypted_value: randomBytes(32).toString('base64') },
        error: null,
      }))
    mockDecryptToken.mockReturnValue(siteSecret)

    const result = await resolveAgentMailWebhookVerificationContext(
      JSON.stringify({ message: { inbox_id: "support@example.com" } }),
      randomBytes(32).toString('base64'),
    )

    expect(result).toEqual({ secret: siteSecret, siteId: "site-1" })
    expect(mockFrom).toHaveBeenNthCalledWith(1, "settings")
    expect(mockFrom).toHaveBeenNthCalledWith(2, "settings")
    expect(mockFrom).toHaveBeenNthCalledWith(3, "site_secrets")
  })

  it("keeps the global secret for inboxes without a site-specific secret", async () => {
    const globalSecret = randomBytes(32).toString('base64')
    mockInboxSites([], ['site-1'])
    mockFrom
      .mockReturnValueOnce(queryReturning({ data: null, error: null }))

    const result = await resolveAgentMailWebhookVerificationContext(
      JSON.stringify({ message: { inbox_id: "support@example.com" } }),
      globalSecret,
    )

    expect(result).toEqual({ secret: globalSecret, siteId: "site-1" })
    expect(mockDecryptToken).not.toHaveBeenCalled()
  })

  it("does not query Vault for a malformed payload", async () => {
    const globalSecret = randomBytes(32).toString('base64')
    const result = await resolveAgentMailWebhookVerificationContext(
      "not-json",
      globalSecret,
    )

    expect(result).toEqual({ secret: globalSecret, siteId: null })
    expect(mockFrom).not.toHaveBeenCalled()
  })

  it("fails closed when a stored secret cannot be decrypted", async () => {
    mockInboxSites(['site-1'], [])
    mockFrom
      .mockReturnValueOnce(queryReturning({
        data: { encrypted_value: "invalid" },
        error: null,
      }))
    mockDecryptToken.mockReturnValue(null)

    const result = await resolveAgentMailWebhookVerificationContext(
      JSON.stringify({ message: { inbox_id: "support@example.com" } }),
      randomBytes(32).toString('base64'),
    )

    expect(result).toEqual({ secret: null, siteId: "site-1" })
  })

  it('does not treat an inbox owner lookup outage as a globally verified unmapped inbox', async () => {
    mockFrom.mockReturnValueOnce(queryReturning({ data: null, error: { message: 'Synthetic storage failure' } }))
    mockFrom.mockReturnValueOnce(queryReturning({ data: [], error: null }))
    await expect(resolveAgentMailWebhookVerificationContext(inboxEvent)).rejects.toThrow()
    expect(mockFrom).not.toHaveBeenCalledWith('site_secrets')
  })

  it.each([
    [['site-a', 'site-b'], []],
    [['site-a'], ['site-b']],
  ])('does not select an arbitrary site for ambiguous ownership', async (top, nested) => {
    mockInboxSites(top, nested)
    await expect(resolveAgentMailWebhookVerificationContext(inboxEvent)).rejects.toThrow()
    expect(mockFrom).not.toHaveBeenCalledWith('site_secrets')
  })

  it('returns null site only when both inbox paths are unmapped', async () => {
    const globalSecret = randomBytes(32).toString('base64')
    mockInboxSites([], [])
    await expect(resolveAgentMailWebhookVerificationContext(inboxEvent, globalSecret))
      .resolves.toEqual({ secret: globalSecret, siteId: null })
    expect(mockFrom).not.toHaveBeenCalledWith('site_secrets')
  })
})
