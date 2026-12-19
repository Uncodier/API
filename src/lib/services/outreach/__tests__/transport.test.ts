jest.mock('@/lib/services/channels/automation-send-guard', () => ({
  ...jest.requireActual('@/lib/services/channels/automation-send-guard'), assertAutomationSendAllowed: jest.fn(async () => undefined),
}));
import { randomBytes } from 'node:crypto';
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn() } }));
jest.mock('@/lib/services/zavu/client', () => ({ sendChannelMessage: jest.fn() }));
jest.mock('@/lib/services/zavu/voice-call-service', () => ({ placeTrackedVoiceCall: jest.fn() }));
jest.mock('@/lib/security/safe-remote-url', () => ({ assertSafeRemoteUrl: jest.fn(async (s: string) => new URL(s)) }));
jest.mock('@/lib/services/channels/email-media', () => ({ resolveEmailMediaAttachment: jest.fn(async () => ({
  filename: 'photo.png', content: Buffer.from('synthetic').toString('base64'), content_type: 'image/png',
})) }));
jest.mock('@/lib/services/email/EmailSendService', () => ({ EmailSendService: { isValidEmail: (s: string) => s.includes('@'), sendEmail: jest.fn() } }));
jest.mock('@/lib/services/email/AgentMailSendService', () => ({ AgentMailSendService: { sendViaAgentMail: jest.fn() } }));
jest.mock('@/lib/services/email/EmailSignatureService', () => ({ EmailSignatureService: { generateAgentSignature: jest.fn(async () => ({ formatted: '' })) } }));
jest.mock('@/lib/services/whatsapp/WhatsAppTemplateService', () => ({ WhatsAppTemplateService: {
  checkResponseWindow: jest.fn(), findExistingTemplate: jest.fn(), checkTemplateApprovalStatus: jest.fn(),
} }));
jest.mock('@/lib/services/whatsapp/twilio-whatsapp-transport', () => ({ sendTwilioWhatsAppMessage: jest.fn() }));
jest.mock('@/lib/utils/token-decryption', () => ({ decryptToken: (s: string) => s }));
jest.mock('@/lib/messaging/lead-merge-fields', () => ({
  personalizeMergeSubjectAndMessage: (subject: string, message: string) => ({ subject, message }),
  fetchSiteNameForMerge: async () => 'Site', buildContentVariablesForLead: () => ({ variables: { '1': 'Ada' } }),
}));
import { prepareOutreachDelivery as prepareActualDelivery, type DeliveryContext } from '../transport';
import { sendChannelMessage } from '@/lib/services/zavu/client';
import { sendTwilioWhatsAppMessage } from '@/lib/services/whatsapp/twilio-whatsapp-transport';
import { EmailSendService } from '@/lib/services/email/EmailSendService';
import { AgentMailSendService } from '@/lib/services/email/AgentMailSendService';
import { WhatsAppTemplateService } from '@/lib/services/whatsapp/WhatsAppTemplateService';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { placeTrackedVoiceCall } from '@/lib/services/zavu/voice-call-service';
import { assertSafeRemoteUrl } from '@/lib/security/safe-remote-url';
import { resolveEmailMediaAttachment } from '@/lib/services/channels/email-media';

const context = (): DeliveryContext => ({
  siteId: 'site', lead: { id: 'lead', email: 'lead@example.com', phone: '+15551234567' },
  conversation: { id: 'conversation' }, message: { id: 'message', content: 'Hello Ada', custom_data: { title: 'Hi!' } },
  account: { id: 'raw-hi-uuid', provider: 'zavu', channel: 'email', config: { zavu_sender_id: 'exact-hi-sender' } },
});
let suspended = false;
async function prepareOutreachDelivery(ctx: DeliveryContext) {
  if (ctx.account.provider === 'zavu') {
    ctx.account.config = { ...ctx.account.config, id: ctx.account.id, type: ctx.account.channel, status: 'connected' };
    (supabaseAdmin.rpc as jest.Mock).mockImplementation(() => ({ abortSignal: async () => ({
      error: null, data: { effective_plan: 'engine', social_media: [], channels: { connections: [{ ...ctx.account.config,
        license_suspended: suspended, status: suspended ? 'license_suspended' : 'connected' }] } },
    }) }));
  }
  return prepareActualDelivery(ctx);
}
beforeEach(() => {
  jest.clearAllMocks(); suspended = false;
  (supabaseAdmin.rpc as jest.Mock).mockReturnValue({ abortSignal: async () => ({ error: null,
    data: { legacy_channels_allowed: true, effective_plan: 'engine', social_media: [], channels: { connections: [] } } }) });
});

test('prepared outreach cannot send after trial expires while raw sender remains connected', async () => {
  const prepared = await prepareOutreachDelivery(context());
  if (!('send' in prepared)) throw new Error(prepared.reason);
  suspended = true;
  await expect(prepared.send()).rejects.toThrow(/current license/);
  expect(sendChannelMessage).not.toHaveBeenCalled();
});

test('prepared outreach cannot dispatch a manually disabled connection', async () => {
  const ctx = context();
  const prepared = await prepareOutreachDelivery(ctx);
  if (!('send' in prepared)) throw new Error(prepared.reason);
  ctx.account.config._license = { manually_disabled: true };
  await expect(prepared.send()).rejects.toThrow(/current license/);
  expect(sendChannelMessage).not.toHaveBeenCalled();
});

test.each(['sms', 'telegram', 'messenger', 'instagram', 'custom_chat'])('exact selected %s sender and server recipient, no email fallback', async channel => {
  const ctx = context(); ctx.account.channel = channel;
  ctx.lead.social_networks = { [channel]: { chat_id: 'known-chat' } };
  (sendChannelMessage as jest.Mock).mockResolvedValue({ message: { id: 'message-id' } });
  const prepared = await prepareOutreachDelivery(ctx);
  if (!('send' in prepared)) throw new Error(prepared.reason);
  await prepared.send();
  expect(sendChannelMessage).toHaveBeenCalledWith({ to: channel === 'sms' ? ctx.lead.phone : 'known-chat', text: 'Hello Ada', channel, senderId: 'exact-hi-sender' });
  expect(EmailSendService.sendEmail).not.toHaveBeenCalled();
});
test('inaccessible telegram recipient defers instead of using phone or email', async () => {
  const ctx = context(); ctx.account.channel = 'telegram';
  expect(await prepareOutreachDelivery(ctx)).toEqual({ reason: 'invalid_recipient' });
  expect(sendChannelMessage).not.toHaveBeenCalled(); expect(EmailSendService.sendEmail).not.toHaveBeenCalled();
});
test.each([{}, { voice_call_consent_status: 'unknown' }, { voice_call_consent_status: 'granted' },
  { voice_call_consent_status: 'granted', voice_call_consent_at: 'invalid' }])('voice without explicit consent uses exact tracked call, never text: %j', async record => {
  const ctx = context(); ctx.account.channel = 'voice';
  Object.assign(ctx.lead, record);
  (placeTrackedVoiceCall as jest.Mock).mockResolvedValue({ call: { id: 'call-id' }, deliveryId: 'delivery-id' });
  const prepared = await prepareOutreachDelivery(ctx);
  expect(placeTrackedVoiceCall).not.toHaveBeenCalled();
  if (!('send' in prepared)) throw new Error(prepared.reason);
  expect(await prepared.send()).toEqual({ success: true, messageId: 'call-id' });
  expect(placeTrackedVoiceCall).toHaveBeenCalledWith(expect.objectContaining({ selectedConnectionId: 'raw-hi-uuid', selectedSenderId: 'exact-hi-sender',
    siteId: 'site', leadId: 'lead', messageId: 'message', greeting: 'Hello Ada', to: ctx.lead.phone }));
  expect(sendChannelMessage).not.toHaveBeenCalled();
});
test.each([{ do_not_call: true, voice_call_consent_status: 'granted' },
  { voice_call_consent_status: 'revoked' }, { voice_call_consent_status: 'denied' }])('explicit voice opt-out blocked before dispatch: %j', async record => {
  const ctx = context(); ctx.account.channel = 'voice';
  Object.assign(ctx.lead, record);
  expect(await prepareOutreachDelivery(ctx)).toEqual({ reason: 'voice_call_opted_out' });
  expect(placeTrackedVoiceCall).not.toHaveBeenCalled(); expect(sendChannelMessage).not.toHaveBeenCalled();
});
test('saved audio format/media retained and URL validated without fetching', async () => {
  const ctx = context(); ctx.account.channel = 'telegram'; ctx.lead.social_networks = { telegram: 'chat-1' };
  Object.assign(ctx.message.custom_data, { message_type: 'audio', media_url: 'https://cdn.example.com/audio.mp3', mime_type: 'audio/mpeg' });
  (sendChannelMessage as jest.Mock).mockResolvedValue({ message: { id: 'audio-id' } });
  const prepared = await prepareOutreachDelivery(ctx);
  if (!('send' in prepared)) throw new Error(prepared.reason);
  await prepared.send();
  expect(assertSafeRemoteUrl).toHaveBeenCalledWith('https://cdn.example.com/audio.mp3');
  expect(sendChannelMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: 'telegram', messageType: 'audio', content: { mediaUrl: 'https://cdn.example.com/audio.mp3', mimeType: 'audio/mpeg' } }));
  (assertSafeRemoteUrl as jest.Mock).mockRejectedValueOnce(new Error('private URL'));
  expect(await prepareOutreachDelivery(ctx)).toEqual({ reason: 'invalid_media_url' });
});

test.each(['whatsapp', 'telegram', 'messenger', 'instagram'])('outreach sends existing images/videos on %s with the selected sender', async channel => {
  jest.mocked(WhatsAppTemplateService.checkResponseWindow).mockResolvedValue({ withinWindow: true });
  for (const message_type of ['image', 'video']) {
    const ctx = context(); ctx.account.channel = channel;
    ctx.lead.social_networks = { [channel]: 'known-chat' };
    ctx.message.content = '';
    Object.assign(ctx.message.custom_data, { message_type, media_url: 'https://media.example.test/file' });
    (sendChannelMessage as jest.Mock).mockResolvedValue({ message: { id: 'media-id' } });
    const prepared = await prepareOutreachDelivery(ctx);
    if (!('send' in prepared)) throw new Error(prepared.reason);
    await prepared.send();
    expect(sendChannelMessage).toHaveBeenLastCalledWith(expect.objectContaining({ senderId: 'exact-hi-sender', channel,
      messageType: message_type, content: { mediaUrl: 'https://media.example.test/file' } }));
  }
});

test('Zavu WhatsApp media cannot bypass the response window or use a text template', async () => {
  const ctx = context(); ctx.account.channel = 'whatsapp';
  Object.assign(ctx.message.custom_data, { message_type: 'video', media_url: 'https://media.example.test/file' });
  jest.mocked(WhatsAppTemplateService.checkResponseWindow).mockResolvedValue({ withinWindow: false });
  expect(await prepareOutreachDelivery(ctx)).toEqual({ reason: 'approved_media_template_required' });
  expect(sendChannelMessage).not.toHaveBeenCalled();
  expect(WhatsAppTemplateService.findExistingTemplate).not.toHaveBeenCalled();
});

test('legacy WhatsApp outreach delivers media inside window but never replaces it with a text template', async () => {
  const ctx = context();
  ctx.account = { id: 'legacy', channel: 'whatsapp', provider: 'whatsapp', config: {
    account_sid: `AC${randomBytes(16).toString('hex')}`, access_token: randomBytes(32).toString('hex'), existingNumber: '+15555550100' } };
  Object.assign(ctx.message.custom_data, { message_type: 'image', media_url: 'https://media.example.test/photo.png' });
  jest.mocked(WhatsAppTemplateService.checkResponseWindow).mockResolvedValue({ withinWindow: true });
  const prepared = await prepareOutreachDelivery(ctx);
  if (!('send' in prepared)) throw new Error(prepared.reason);
  await prepared.send();
  expect(sendTwilioWhatsAppMessage).toHaveBeenCalledWith(expect.objectContaining({ mediaUrls: ['https://media.example.test/photo.png'], strictSingleMessage: true }));
  jest.mocked(WhatsAppTemplateService.checkResponseWindow).mockResolvedValue({ withinWindow: false });
  expect(await prepareOutreachDelivery(ctx)).toEqual({ reason: 'approved_media_template_required' });
});

test('selected AgentMail outreach sends actual attachment bytes without a link fallback', async () => {
  const ctx = context();
  ctx.account = { id: 'agent', channel: 'email', provider: 'agent_email', config: { username: 'agent', domain: 'example.test' } };
  const previous = process.env.AGENTMAIL_API_KEY;
  process.env.AGENTMAIL_API_KEY = randomBytes(32).toString('hex');
  try {
    Object.assign(ctx.message.custom_data, { message_type: 'image', media_url: 'https://media.example.test/photo.png' });
    jest.mocked(AgentMailSendService.sendViaAgentMail).mockResolvedValue({ success: true, status: 'sent', external_message_id: 'provider' } as any);
    const prepared = await prepareOutreachDelivery(ctx);
    if (!('send' in prepared)) throw new Error(prepared.reason);
    await prepared.send('makinari-outreach-attempt');
    expect(resolveEmailMediaAttachment).toHaveBeenCalledWith({ messageType: 'image', content: { mediaUrl: 'https://media.example.test/photo.png' } });
    expect(AgentMailSendService.sendViaAgentMail).toHaveBeenCalledWith(expect.objectContaining({ deliveryReference: 'makinari-outreach-attempt', attachments: [{
      filename: 'photo.png', content: Buffer.from('synthetic').toString('base64'), content_type: 'image/png',
    }] }));
  } finally {
    if (previous === undefined) delete process.env.AGENTMAIL_API_KEY; else process.env.AGENTMAIL_API_KEY = previous;
  }
});

test('selected Zavu hi email invokes exact sender and recipient, never implicit account lookup', async () => {
  (sendChannelMessage as jest.Mock).mockResolvedValue({ message: { id: 'zavu-id' } });
  const prepared = await prepareOutreachDelivery(context());
  expect(sendChannelMessage).not.toHaveBeenCalled(); // preparation read-only
  if (!('send' in prepared)) throw new Error(prepared.reason);
  expect(await prepared.send('makinari-outreach-attempt')).toEqual({ success: true, messageId: 'zavu-id' });
  expect(sendChannelMessage).toHaveBeenCalledWith({ to: 'lead@example.com', text: 'Hello Ada', channel: 'email', senderId: 'exact-hi-sender', subject: 'Hi!',
    metadata: { makinari_outreach_ref: 'makinari-outreach-attempt' }, idempotencyKey: 'makinari-outreach-attempt' });
  expect(EmailSendService.sendEmail).not.toHaveBeenCalled(); expect(AgentMailSendService.sendViaAgentMail).not.toHaveBeenCalled();
});
test('Zavu failure does not retry or fall back to SMTP, AgentMail or Twilio', async () => {
  (sendChannelMessage as jest.Mock).mockRejectedValue(new Error('ambiguous network error'));
  const prepared = await prepareOutreachDelivery(context());
  if (!('send' in prepared)) throw new Error(prepared.reason);
  await expect(prepared.send()).rejects.toThrow('ambiguous');
  expect(sendChannelMessage).toHaveBeenCalledTimes(1);
  expect(EmailSendService.sendEmail).not.toHaveBeenCalled(); expect(AgentMailSendService.sendViaAgentMail).not.toHaveBeenCalled(); expect(sendTwilioWhatsAppMessage).not.toHaveBeenCalled();
});
test('Zavu WhatsApp uses phone unchanged with exact sender', async () => {
  const ctx = context(); ctx.account.channel = 'whatsapp';
  (sendChannelMessage as jest.Mock).mockResolvedValue({ message: { id: 'wa-id' } });
  const prepared = await prepareOutreachDelivery(ctx);
  if (!('send' in prepared)) throw new Error(prepared.reason);
  await prepared.send();
  expect(sendChannelMessage).toHaveBeenCalledWith({ to: '+15551234567', text: 'Hello Ada', channel: 'whatsapp', senderId: 'exact-hi-sender' });
});
test('explicit AgentMail fails without falling through to SMTP', async () => {
  process.env.AGENTMAIL_API_KEY = 'test';
  const ctx = context(); ctx.account = { id: 'agent_email', provider: 'agent_email', channel: 'email', config: { username: 'hi', domain: 'example.com' } };
  (AgentMailSendService.sendViaAgentMail as jest.Mock).mockRejectedValue(new Error('provider failed'));
  const prepared = await prepareOutreachDelivery(ctx);
  if (!('send' in prepared)) throw new Error(prepared.reason);
  await expect(prepared.send()).rejects.toThrow();
  expect(EmailSendService.sendEmail).not.toHaveBeenCalled(); expect(sendChannelMessage).not.toHaveBeenCalled();
  delete process.env.AGENTMAIL_API_KEY;
});
test('explicit SMTP pins fresh selected credentials, refuses another account token', async () => {
  const ctx = context(); ctx.account = { id: 'email', provider: 'email', channel: 'email', config: { email: 'hi@example.com' } };
  const query: any = { select: () => query, eq: () => query, then: (resolve: any) => Promise.resolve(resolve({ data: [{ identifier: 'other@example.com', encrypted_value: 'secret' }], error: null })) };
  (supabaseAdmin.from as jest.Mock).mockReturnValue(query);
  expect(await prepareOutreachDelivery(ctx)).toEqual({ reason: 'selected_account_unavailable' });
  expect(EmailSendService.sendEmail).not.toHaveBeenCalled(); expect(AgentMailSendService.sendViaAgentMail).not.toHaveBeenCalled();
});
test('approved exact template on selected Twilio account sends once under same closure', async () => {
  const ctx = context(); ctx.account = { id: 'whatsapp', provider: 'whatsapp', channel: 'whatsapp', config: { account_sid: 'AC-selected', access_token: 'selected-secret', from_number: '+15557654321' } };
  (WhatsAppTemplateService.checkResponseWindow as jest.Mock).mockResolvedValue({ withinWindow: false });
  (WhatsAppTemplateService.findExistingTemplate as jest.Mock).mockResolvedValue({ templateSid: 'HX-exact', templatedBody: 'Hello {{1}}', placeholderMap: ['lead.name'] });
  (WhatsAppTemplateService.checkTemplateApprovalStatus as jest.Mock).mockResolvedValue({ approved: true });
  (sendTwilioWhatsAppMessage as jest.Mock).mockResolvedValue({ success: true, messageId: 'SM-id' });
  const prepared = await prepareOutreachDelivery(ctx);
  expect(sendTwilioWhatsAppMessage).not.toHaveBeenCalled();
  if (!('send' in prepared)) throw new Error(prepared.reason);
  await prepared.send();
  expect(WhatsAppTemplateService.findExistingTemplate).toHaveBeenCalledWith('Hello Ada', 'site', 'AC-selected', { approvedExactOnly: true, trackUsage: false });
  expect(sendTwilioWhatsAppMessage).toHaveBeenCalledWith(expect.objectContaining({ accountSid: 'AC-selected', authToken: 'selected-secret', fromNumber: '+15557654321', strictSingleMessage: true, contentSid: 'HX-exact', contentVariables: { '1': 'Ada' } }));
});
test('missing approved template defers without creating or sending', async () => {
  const ctx = context(); ctx.account = { id: 'whatsapp', provider: 'whatsapp', channel: 'whatsapp', config: { account_sid: 'AC-selected', access_token: 'selected-secret' } };
  (WhatsAppTemplateService.checkResponseWindow as jest.Mock).mockResolvedValue({ withinWindow: false });
  (WhatsAppTemplateService.findExistingTemplate as jest.Mock).mockResolvedValue({});
  expect(await prepareOutreachDelivery(ctx)).toEqual({ reason: 'approved_template_required' });
  expect(sendTwilioWhatsAppMessage).not.toHaveBeenCalled();
});

it.each(['agent_email', 'email', 'agent_whatsapp', 'whatsapp'] as const)('refuses even an explicitly named unmetered %s sender', async provider => {
  const ctx = context();
  ctx.account = { ...ctx.account, provider };
  (supabaseAdmin.rpc as jest.Mock).mockReturnValue({ abortSignal: async () => ({ data: {
    legacy_channels_allowed: false, effective_plan: 'commission', social_media: [], channels: { connections: [] },
  } }) });
  await expect(prepareActualDelivery(ctx)).rejects.toMatchObject({ status: 403 });
  expect(sendTwilioWhatsAppMessage).not.toHaveBeenCalled(); expect(AgentMailSendService.sendViaAgentMail).not.toHaveBeenCalled();
  expect(EmailSendService.sendEmail).not.toHaveBeenCalled(); expect(sendChannelMessage).not.toHaveBeenCalled();
});
