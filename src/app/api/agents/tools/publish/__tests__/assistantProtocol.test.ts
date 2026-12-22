import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.unstable_mockModule('../../content/create/core', () => ({
  createContentCore: jest.fn(),
}));
jest.unstable_mockModule('../../content/update/core', () => ({
  updateContentCore: jest.fn(),
}));
const stableGetClient = jest.fn<any>();
jest.unstable_mockModule('@/lib/integrations/outstand/client', () => ({ getOutstandClient: stableGetClient }));
jest.unstable_mockModule('@/lib/integrations/outstand/conversation-access', () => ({
  authorizeOutstandConversation: jest.fn(),
}));
jest.unstable_mockModule('@/lib/integrations/outstand/inbox-sync', () => ({
  recordOutstandMessage: jest.fn(),
}));
jest.unstable_mockModule('../../sendBulkMessages/assistantProtocol', () => ({
  sendBulkMessagesTool: jest.fn(),
}));
jest.unstable_mockModule('../../sendEmail/core', () => ({
  sendEmailCore: jest.fn(),
}));
jest.unstable_mockModule('@/lib/services/whatsapp/WhatsAppSendService', () => ({
  WhatsAppSendService: { sendMessage: jest.fn() },
}));
jest.unstable_mockModule('@/lib/database/lead-db', () => ({
  getLeadById: jest.fn(),
}));

jest.unstable_mockModule('@/lib/database/content-db', () => ({ getContentById: jest.fn() }));
jest.unstable_mockModule('@/lib/database/supabase-client', () => ({ supabaseAdmin: {
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { name: 'Acme' } }) }) }) }),
} }));
jest.unstable_mockModule('@/lib/database/audience-db', () => ({ getAudienceById: async () => ({ site_id: siteId, status: 'ready' }) }));
const exactSend = jest.fn<any>();
jest.unstable_mockModule('@/lib/messaging/exact-delivery', () => ({
  sendExactDelivery: exactSend,
  loadExactAccount: async (_site: string, channel: string, connectionId: string) => ({
    id: connectionId, provider: 'zavu', config: { type: channel, status: 'connected', zavu_sender_id: `${connectionId}-sender` },
  }),
}));
jest.unstable_mockModule('@/lib/services/zavu/voice-call-service', () => ({ assertVoiceCallAllowed: jest.fn() }));
jest.unstable_mockModule('@/lib/database/supabase-server', () => ({ supabaseAdmin: {
  from: () => { throw new Error('Voice tracking is exercised by the real-adapter test-voice-delivery suite.'); },
} }));
jest.unstable_mockModule('@/lib/messaging/delivery-routing', async () => {
  const actual = await import('@/lib/custom-automation/test-helpers/load-runtime-module');
  const routing = actual.loadRuntimeModule<typeof import('@/lib/messaging/delivery-routing')>('src/lib/messaging/delivery-routing.ts', {
    '@/lib/billing/default-channels': {
      allowsDefaultChannels: () => { throw new Error('Unexpected default-channel check in the isolated publish routing mock.'); },
    },
    '@/lib/billing/licensed-resources': {
      getSiteLicensedResources: () => { throw new Error('Unexpected license lookup in the isolated publish routing mock.'); },
    },
    '@/lib/services/outreach/policy': {},
  });
  return { ...routing, resolveDeliveryRoutes: async (_site: string, args: any) => routing.parseDeliveryRoutes(args).map(route => ({ ...route, connection_id: 'selected-2' })) };
});

let publishTool: typeof import('../assistantProtocol').publishTool;
type GetLead = typeof import('@/lib/database/lead-db').getLeadById;
type SendEmail = typeof import('../../sendEmail/core').sendEmailCore;
type SendBulk = typeof import('../../sendBulkMessages/assistantProtocol').sendBulkMessagesTool;
type GetClient = typeof import('@/lib/integrations/outstand/client').getOutstandClient;
type Authorize = typeof import('@/lib/integrations/outstand/conversation-access').authorizeOutstandConversation;
type RecordMessage = typeof import('@/lib/integrations/outstand/inbox-sync').recordOutstandMessage;
let mockedGetLeadById: jest.MockedFunction<GetLead>;
let mockedSendEmailCore: jest.MockedFunction<SendEmail>;
let mockedSendBulkMessagesTool: jest.MockedFunction<SendBulk>;
let mockedGetOutstandClient: jest.MockedFunction<GetClient>;
let mockedAuthorizeOutstandConversation: jest.MockedFunction<Authorize>;
let mockedRecordOutstandMessage: jest.MockedFunction<RecordMessage>;

beforeAll(async () => {
  ({ publishTool } = await import('../assistantProtocol'));
  mockedGetLeadById = jest.mocked((await import('@/lib/database/lead-db')).getLeadById);
  mockedSendEmailCore = exactSend;
  mockedSendBulkMessagesTool = jest.mocked((await import('../../sendBulkMessages/assistantProtocol')).sendBulkMessagesTool);
  mockedGetOutstandClient = jest.mocked((await import('@/lib/integrations/outstand/client')).getOutstandClient);
  mockedAuthorizeOutstandConversation = jest.mocked((await import('@/lib/integrations/outstand/conversation-access')).authorizeOutstandConversation);
  mockedRecordOutstandMessage = jest.mocked((await import('@/lib/integrations/outstand/inbox-sync')).recordOutstandMessage);
});

const siteId = '00000000-0000-4000-8000-000000000001';
const leadId = '00000000-0000-4000-8000-000000000002';
const bulkExecuteMock = jest.fn(async (..._args: Parameters<ReturnType<SendBulk>['execute']>) => ({ success: true }));
const sendConversationMessageMock = jest.fn();
const getMediaMock = jest.fn();

describe('publish test delivery', () => {
  it('exposes exact destination fields and channel-specific test recipients to the tool model', () => {
    const properties = publishTool(siteId).parameters.properties;
    expect(properties).toHaveProperty('connection_id'); expect(properties).toHaveProperty('delivery_routes');
    expect(properties).toHaveProperty('test_recipients');
  });
  afterEach(() => { jest.restoreAllMocks(); });
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected live request'));
    mockedGetLeadById.mockResolvedValue({
      id: leadId,
      site_id: siteId,
      name: 'Sergio Prado',
      email: 'lead@example.com',
      phone: '+15551234567',
    } as Awaited<ReturnType<GetLead>>);
    mockedSendEmailCore.mockResolvedValue({ success: true, status: 'sent' });
    mockedSendBulkMessagesTool.mockReturnValue({
      execute: bulkExecuteMock,
    } as unknown as ReturnType<SendBulk>);
    mockedGetOutstandClient.mockReturnValue({
      sendConversationMessage: sendConversationMessageMock,
      getMedia: getMediaMock,
    } as unknown as ReturnType<GetClient>);
    sendConversationMessageMock.mockResolvedValue({
      success: true,
      message: { id: 'outstand-message-1', status: 'pending' },
    } as never);
    mockedAuthorizeOutstandConversation.mockResolvedValue({
      success: true,
      conversation: { id: 'outstand-conversation-1' },
    } as never);
    mockedRecordOutstandMessage.mockResolvedValue();
  });

  it('uses test_lead_id for personalization while honoring an explicit recipient', async () => {
    const result = await publishTool(siteId, undefined, 'instance-id').execute({
      is_test: true,
      test_lead_id: leadId,
      test_recipient: 'preview@example.com',
      channel: 'email',
      audience_email_mode: 'newsletter',
      subject: 'Hello {{lead.first_name}}',
      text: 'Welcome {{lead.name}}',
      placeholders_when_unresolved: 'strip_tokens',
    });

    expect(result.success).toBe(true);
    expect(mockedGetLeadById).toHaveBeenCalledWith(leadId);
    expect(mockedSendEmailCore).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'preview@example.com',
        lead_id: leadId,
        subject: '[TEST] Hello Sergio',
        message: '[TEST] Welcome Sergio Prado',
        placeholder_policy: 'strip_tokens',
      }),
    );
  });

  it('uses the lead email when no explicit recipient is provided', async () => {
    await publishTool(siteId).execute({
      is_test: true,
      test_lead_id: leadId,
      channel: 'email',
      subject: 'Test',
      text: 'Hello',
    });

    expect(mockedSendEmailCore).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'lead@example.com',
        lead_id: leadId,
      }),
    );
  });

  it('sends mixed-channel tests to typed recipients through each exact destination', async () => {
    const result = await publishTool(siteId).execute({ is_test: true, text: 'Hello', subject: 'Test',
      test_recipients: { email: 'preview@example.invalid', phone: '+14155550101' }, delivery_routes: [
        { channel: 'email', connection_id: 'email-2' }, { channel: 'whatsapp', connection_id: 'wa-2' },
      ] });
    expect(result.success).toBe(true);
    expect(exactSend.mock.calls.map(([input]: any[]) => [input.channel, input.to, input.connection_id])).toEqual([
      ['email', 'preview@example.invalid', 'selected-2'], ['whatsapp', '+14155550101', 'selected-2'],
    ]);
  });

  it('rejects invalid later test recipients before the first real send or content write', async () => {
    const result = await publishTool(siteId).execute({ is_test: true, title: 'Test', type: 'text', text: 'Hello', subject: 'Test',
      test_recipients: { email: 'preview@example.invalid', phone: 'not-a-phone' }, delivery_routes: [
        { channel: 'email', connection_id: 'email-2' }, { channel: 'whatsapp', connection_id: 'wa-2' },
      ] });
    expect(result.success).toBe(false);
    expect(exactSend).not.toHaveBeenCalled();
  });

  it('refuses to send merge tokens without a lead identity', async () => {
    const result = await publishTool(siteId).execute({
      is_test: true,
      test_recipient: 'preview@example.com',
      channel: 'email',
      subject: 'Test',
      text: 'Hello {{lead.name}}',
    });

    expect(result).toMatchObject({
      success: false,
      error: 'A valid test_lead_id is required when a test message contains merge fields.',
    });
    expect(mockedSendEmailCore).not.toHaveBeenCalled();
  });

  it('rejects a lead belonging to another site', async () => {
    mockedGetLeadById.mockResolvedValueOnce({
      id: leadId,
      site_id: '00000000-0000-4000-8000-000000000099',
      name: 'Other Site Lead',
      email: 'other@example.com',
    } as Awaited<ReturnType<GetLead>>);

    const result = await publishTool(siteId).execute({
      is_test: true,
      test_lead_id: leadId,
      channel: 'email',
      subject: 'Test',
      text: 'Hello',
    });

    expect(result.success).toBe(false);
    expect(mockedSendEmailCore).not.toHaveBeenCalled();
  });

  it('passes the conversational Voice mode to the bulk sender', async () => {
    const result = await publishTool(siteId).execute({
      audience_id: '00000000-0000-4000-8000-000000000003',
      delivery_routes: [{ channel: 'voice', connection_id: 'selected-2', voice_mode: 'agent_call' }],
      text: 'Hello, this is Acme calling about your appointment.',
      objective: 'Confirm the appointment',
      additional_context: 'Offer a morning or afternoon slot.',
    });

    expect(result.success).toBe(true);
    expect(bulkExecuteMock).toHaveBeenCalledWith(expect.objectContaining({
      delivery_routes: [{ channel: 'voice', connection_id: 'selected-2', voice_mode: 'agent_call' }],
      objective: 'Confirm the appointment',
      additional_context: 'Offer a morning or afternoon slot.',
    }), expect.objectContaining({
      version: 1,
      site_id: siteId,
      intent: 'Confirm the appointment',
      source: expect.objectContaining({ tool: 'publish' }),
    }));
  });

  it('sends a scheduled Instagram DM through the Conversations API', async () => {
    const scheduledAt = new Date(Date.now() + 60_000).toISOString();

    const result = await publishTool(siteId).execute({
      text: 'Your order is ready.',
      instagram_dm: {
        conversation_id: 'outstand-conversation-1',
        media_urls: ['https://cdn.example.com/order.jpg'],
        scheduled_at: scheduledAt,
      },
    });

    expect(result.instagram_dm?.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.actions_attempted).toContain('instagram_dm');
    expect(sendConversationMessageMock).toHaveBeenCalledWith(
      'outstand-conversation-1',
      {
        content: 'Your order is ready.',
        media_urls: ['https://cdn.example.com/order.jpg'],
        scheduled_at: scheduledAt,
      },
      siteId,
    );
  });

  it('resolves uploaded assets to public URLs for an Instagram DM', async () => {
    getMediaMock.mockResolvedValueOnce({
      success: true,
      data: { url: 'https://media.outstand.so/image.jpg' },
    } as never);

    await publishTool(siteId).execute({
      assets: ['media-1'],
      instagram_dm: { conversation_id: 'outstand-conversation-1' },
    });

    expect(sendConversationMessageMock).toHaveBeenCalledWith(
      'outstand-conversation-1',
      { media_urls: ['https://media.outstand.so/image.jpg'] },
      siteId,
    );
  });

  it('uses urls as Instagram DM text content', async () => {
    const result = await publishTool(siteId).execute({
      urls: ['https://example.com/order'],
      instagram_dm: { conversation_id: 'outstand-conversation-1' },
    });

    expect(result.success).toBe(true);
    expect(sendConversationMessageMock).toHaveBeenCalledWith(
      'outstand-conversation-1',
      { content: 'https://example.com/order' },
      siteId,
    );
  });

  it('rejects an Instagram DM scheduled in the past', async () => {
    const result = await publishTool(siteId).execute({
      text: 'Too late',
      instagram_dm: {
        conversation_id: 'outstand-conversation-1',
        scheduled_at: new Date(Date.now() - 60_000).toISOString(),
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('future ISO 8601');
    expect(sendConversationMessageMock).not.toHaveBeenCalled();
  });
});
