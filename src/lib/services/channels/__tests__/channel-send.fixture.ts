jest.mock('@/lib/services/channels/automation-send-guard', () => ({
  ...jest.requireActual('@/lib/services/channels/automation-send-guard'), assertAutomationSendAllowed: jest.fn(async () => undefined),
}));
import { ChannelSendService, sanitizeZavuRecipient } from '../ChannelSendService';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import * as zavuClient from '@/lib/services/zavu/client';
import * as longReplyAudio from '../long-reply-audio';
import { getOutstandClient } from '@/lib/integrations/outstand/client';
import { authorizeOutstandConversation } from '@/lib/integrations/outstand/conversation-access';
import { deliverExplicitAudio } from '../explicit-audio-delivery';
import { audioSenderIdentity } from '../audio-sender-identity';
import { resolveAudioRouting } from '../audio-routing';
import { deliverZavuTemplate } from '@/lib/services/whatsapp/zavu-template-delivery';
import { WhatsAppTemplateService } from '@/lib/services/whatsapp/WhatsAppTemplateService';
import { assertAutomationSendAllowed, AutomationSendSuppressed } from '../automation-send-guard';
import { assertSafeRemoteUrl } from '@/lib/security/safe-remote-url';
import { requireSavedOutboundMedia } from '../saved-outbound-media';
jest.mock('../saved-outbound-media', () => ({ requireSavedOutboundMedia: jest.fn(async () => undefined) }));
jest.mock('../native-media-delivery', () => ({ dispatchNativeMedia: jest.fn(async (_input: unknown, _provider: string, send: () => Promise<unknown>) => send()) }));
jest.mock('@/lib/security/safe-remote-url', () => ({ assertSafeRemoteUrl: jest.fn(async () => undefined) }));
jest.mock('@/lib/services/whatsapp/zavu-template-delivery', () => ({ deliverZavuTemplate: jest.fn(), TemplateDeliveryError: class extends Error {} }));
jest.mock('../audio-routing', () => ({ resolveAudioRouting: jest.fn() }));
jest.mock('../explicit-audio-delivery', () => ({ deliverExplicitAudio: jest.fn(), markAudioPreflightFailed: jest.fn(), AudioDeliveryError: class extends Error {} }));
jest.mock('@/lib/services/whatsapp/WhatsAppTemplateService', () => ({ WhatsAppTemplateService: {
  checkResponseWindow: jest.fn(async () => ({ withinWindow: true })),
} }));

const mockedSupabase = supabaseAdmin as any;

// Mock database and provider boundaries.
jest.mock('@/lib/database/supabase-client', () => ({
  supabaseAdmin: {
    from: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    eq: jest.fn().mockReturnThis(),
    single: jest.fn(),
    maybeSingle: jest.fn(),
    rpc: jest.fn(),
  }
}));

jest.mock('@/lib/services/zavu/client', () => ({
  sendChannelMessage: jest.fn()
}));
jest.mock('@/lib/integrations/outstand/client', () => ({
  getOutstandClient: jest.fn(),
}));
jest.mock('@/lib/integrations/outstand/conversation-access', () => ({
  authorizeOutstandConversation: jest.fn(),
}));

jest.mock('../long-reply-audio', () => ({
  tryPrepareLongReplyAudio: jest.fn().mockResolvedValue(null)
}));

const mockSiteId = 'test-site-id';
const mockTo = '123456789';
const mockMessage = 'Hello from Telegram';
const mockSenderId = 'zavu-sender-123';

beforeEach(() => {
  jest.clearAllMocks();
  mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [] } } });
  jest.mocked(requireSavedOutboundMedia).mockResolvedValue(undefined);
  jest.mocked(WhatsAppTemplateService.checkResponseWindow).mockResolvedValue({ withinWindow: true });
  mockedSupabase.maybeSingle.mockResolvedValue({ data: { custom_data: {} } });
  jest.mocked(resolveAudioRouting).mockImplementation(async input => ({ kind: 'zavu',
    connectionId: typeof input.connectionId === 'string' ? input.connectionId : 'connection-0', senderId: mockSenderId }));
  mockedSupabase.rpc.mockImplementation(() => ({ abortSignal: async () => {
    const result = await mockedSupabase.single();
    if (!result?.data) return result;
    return { ...result, data: { ...result.data, social_media: [], legacy_channels_allowed: true, effective_plan: 'engine',
      channels: { ...result.data.channels, connections: (result.data.channels.connections || []).map((c: any, index: number) =>
        ({ id: `connection-${index}`, status: 'connected', license_suspended: false, ...c })) } } };
  } }));
  (authorizeOutstandConversation as jest.Mock).mockResolvedValue({
    success: true,
    conversation: {
      id: 'outstand-conversation-1',
      socialAccountId: 'account-1',
    },
  } as never);
});

export { ChannelSendService, sanitizeZavuRecipient, mockedSupabase, supabaseAdmin, zavuClient, longReplyAudio,
  getOutstandClient, authorizeOutstandConversation, deliverExplicitAudio, audioSenderIdentity, resolveAudioRouting,
  deliverZavuTemplate, WhatsAppTemplateService, assertAutomationSendAllowed, AutomationSendSuppressed,
  assertSafeRemoteUrl, requireSavedOutboundMedia, mockSiteId, mockTo, mockMessage, mockSenderId };
