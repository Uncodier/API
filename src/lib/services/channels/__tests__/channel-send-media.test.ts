import { ChannelSendService, mockedSupabase, zavuClient, longReplyAudio, getOutstandClient, deliverExplicitAudio, audioSenderIdentity, resolveAudioRouting, deliverZavuTemplate, WhatsAppTemplateService, assertAutomationSendAllowed, AutomationSendSuppressed, assertSafeRemoteUrl, requireSavedOutboundMedia, mockSiteId, mockTo, mockSenderId } from './channel-send.fixture';

describe('ChannelSendService media', () => {
  it('uses the saved media connection rather than first channel sender', async () => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: 'telegram', zavu_sender_id: 'first' }, { type: 'telegram', zavu_sender_id: 'saved' },
    ] } } });
    jest.mocked(requireSavedOutboundMedia).mockResolvedValue({ connection_id: 'connection-1' });
    jest.mocked(zavuClient.sendChannelMessage).mockResolvedValue({ message: { id: 'sent', status: 'sent' } } as any);
    expect((await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message: '', conversation_id: 'conversation', message_id: 'message', message_type: 'image', media_url: 'https://assets.example.test/photo' })).success).toBe(true);
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith(expect.objectContaining({ senderId: 'saved' }));
  });

  it('saved approval or metadata mismatch rejects before any provider including Outstand', async () => {
    jest.mocked(requireSavedOutboundMedia).mockRejectedValue(Object.assign(new Error('Unapproved media'), { status: 400 }));
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'instagram', to: mockTo,
      message: '', conversation_id: 'conversation', message_id: 'message', message_type: 'image', media_url: 'https://assets.example.test/photo' }))
      .toMatchObject({ success: false, status: 400 });
    expect(getOutstandClient).not.toHaveBeenCalled();
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('unbound saved Instagram media cannot fall through to an arbitrary Zavu connection', async () => {
    jest.mocked(requireSavedOutboundMedia).mockResolvedValue({ message_type: 'image' });
    mockedSupabase.maybeSingle.mockResolvedValue({ data: { custom_data: {} } });
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'instagram', to: mockTo,
      message: '', conversation_id: 'conversation', message_id: 'message', message_type: 'image', media_url: 'https://assets.example.test/photo' }))
      .toMatchObject({ success: false, status: 400 });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('bound saved Instagram media bypasses stale Outstand metadata and pins Zavu', async () => {
    jest.mocked(requireSavedOutboundMedia).mockResolvedValue({ connection_id: 'connection-0' });
    mockedSupabase.maybeSingle.mockResolvedValue({ data: { custom_data: { outstand_conversation_id: 'stale-outstand' } } });
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [{ type: 'instagram', zavu_sender_id: 'bound-zavu' }] } } });
    jest.mocked(zavuClient.sendChannelMessage).mockResolvedValue({ message: { id: 'sent', status: 'sent' } } as any);
    expect((await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'instagram', to: mockTo,
      message: '', conversation_id: 'conversation', message_id: 'message', message_type: 'image', media_url: 'https://assets.example.test/photo' })).success).toBe(true);
    expect(getOutstandClient).not.toHaveBeenCalled();
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith(expect.objectContaining({ senderId: 'bound-zavu' }));
  });

  it.each(['image', 'video', 'audio', 'document'] as const)('sends media-only %s using the exact selected Zavu sender and payload', async message_type => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: 'messenger', zavu_sender_id: mockSenderId },
    ] } }, error: null });
    jest.mocked(zavuClient.sendChannelMessage).mockResolvedValue({ message: { id: 'media-sent', status: 'queued' } });
    const mime_type = message_type === 'document' ? 'application/pdf' : `${message_type}/example`;
    const media_url = 'https://assets.example.test/media';
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'messenger', to: mockTo,
      message_type, media_url, mime_type })).toEqual({ success: true, messageId: 'media-sent', provider: 'zavu' });
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith({ to: mockTo, channel: 'messenger',
      senderId: mockSenderId, messageType: message_type, content: { mediaUrl: media_url, mimeType: mime_type }, subject: undefined });
    expect(assertSafeRemoteUrl).toHaveBeenCalledWith(media_url);
    expect(assertAutomationSendAllowed).toHaveBeenCalledTimes(2);
    expect(longReplyAudio.tryPrepareLongReplyAudio).not.toHaveBeenCalled();
    expect(deliverExplicitAudio).not.toHaveBeenCalled();
  });

  it.each(['sms', 'voice', 'facebook', 'instagram'])('rejects unsupported %s document without any provider sends', async channel => {
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel, to: mockTo,
      message: 'Do not downgrade', message_type: 'document', media_url: 'https://assets.example.test/file.pdf' }))
      .toMatchObject({ success: false, status: 400 });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
    expect(getOutstandClient).not.toHaveBeenCalled();
    expect(mockedSupabase.from).not.toHaveBeenCalled();
  });

  it('rejects generated speech combined with explicit media without dispatch or speech generation', async () => {
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message: 'Hello', message_type: 'audio', media_url: 'https://assets.example.test/a.mp3', response_format: 'audio' }))
      .toMatchObject({ success: false, status: 400 });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
    expect(deliverExplicitAudio).not.toHaveBeenCalled();
  });

  it('requires public media DNS and never downgrades an unsafe attachment to text', async () => {
    jest.mocked(assertSafeRemoteUrl).mockRejectedValueOnce(new Error('private address'));
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message: 'Hello', message_type: 'image', media_url: 'https://private.example.test/a.jpg' }))
      .toMatchObject({ success: false, status: 400 });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('blocks existing WhatsApp media outside the response window without text template substitution', async () => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: 'whatsapp', zavu_sender_id: mockSenderId },
    ] } }, error: null });
    jest.mocked(WhatsAppTemplateService.checkResponseWindow).mockResolvedValueOnce({ withinWindow: false });
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'whatsapp', to: mockTo,
      message_type: 'image', media_url: 'https://assets.example.test/a.jpg' })).toMatchObject({ success: false, status: 400 });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
    expect(deliverZavuTemplate).not.toHaveBeenCalled();
  });

  it('uses a connected Zavu Instagram sender for a saved non-comment conversation with no Outstand metadata', async () => {
    const query: Record<string, jest.Mock> = {};
    query.select = jest.fn(() => query);
    query.eq = jest.fn(() => query);
    query.maybeSingle = jest.fn(async () => ({ data: { custom_data: { source: 'instagram' } }, error: null }));
    mockedSupabase.from.mockReturnValueOnce(query);
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: 'instagram', zavu_sender_id: mockSenderId },
    ] } }, error: null });
    jest.mocked(zavuClient.sendChannelMessage).mockResolvedValue({ message: { id: 'ig-zavu', status: 'queued' } });
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'instagram', to: 'ig-user',
      conversation_id: 'local-dm', message_type: 'image', media_url: 'https://assets.example.test/a.jpg' }))
      .toEqual({ success: true, messageId: 'ig-zavu', provider: 'zavu' });
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: 'instagram',
      senderId: mockSenderId, messageType: 'image', content: { mediaUrl: 'https://assets.example.test/a.jpg' } }));
    expect(getOutstandClient).not.toHaveBeenCalled();
  });

  it.each([{ message: { id: 'failed', status: 'failed' } }, { message: { id: 'missing-status' } },
    { success: false, message: { id: 'declined', status: 'sent' } }])('does not report media success without provider acceptance', async response => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: 'telegram', zavu_sender_id: mockSenderId },
    ] } }, error: null });
    jest.mocked(zavuClient.sendChannelMessage).mockResolvedValue(response);
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message_type: 'image', media_url: 'https://assets.example.test/a.jpg' })).toMatchObject({ success: false });
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledTimes(1);
  });

  it('rechecks automation suppression immediately before media dispatch', async () => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: 'telegram', zavu_sender_id: mockSenderId },
    ] } }, error: null });
    jest.mocked(assertAutomationSendAllowed).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new AutomationSendSuppressed('agent_snoozed'));
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message_type: 'image', media_url: 'https://assets.example.test/a.jpg' })).toMatchObject({ skipped: true, delivered: false });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('keeps explicit text as text even when long or containing an audio URL', async () => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: 'telegram', zavu_sender_id: mockSenderId },
    ] } }, error: null });
    jest.mocked(zavuClient.sendChannelMessage).mockResolvedValue({ message: { id: 'sent' } });
    const message = 'Long reply '.repeat(100) + 'https://assets.example.test/storage/v1/object/public/a.mp3';
    const result = await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message, response_format: 'text' });
    expect(result.success).toBe(true);
    expect(longReplyAudio.tryPrepareLongReplyAudio).not.toHaveBeenCalled();
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith(expect.objectContaining({ text: message }));
  });

  it.each(['telegram', 'messenger', 'whatsapp'])('routes explicit %s audio through the durable delivery owner', async channel => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: channel, zavu_sender_id: mockSenderId },
    ] } }, error: null });
    jest.mocked(deliverExplicitAudio).mockImplementationOnce(async params => params.dispatch({
      audioUrl: 'https://assets.example.test/reply.mp3', mimeType: 'audio/mpeg',
    }));
    jest.mocked(zavuClient.sendChannelMessage).mockResolvedValue({ message: { id: 'audio-sent', status: 'sent' } });
    const result = await ChannelSendService.sendMessage({ site_id: mockSiteId, channel, to: mockTo,
      message: 'Hi', response_format: 'audio', message_id: 'saved', conversation_id: 'conversation' });
    expect(result.messageId).toBe('audio-sent');
    expect(longReplyAudio.tryPrepareLongReplyAudio).not.toHaveBeenCalled();
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith(expect.objectContaining({ messageType: 'audio',
      content: { mediaUrl: 'https://assets.example.test/reply.mp3', mimeType: 'audio/mpeg' } }));
  });

  it('rejects Instagram audio without falling back to text', async () => {
    const result = await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'instagram', to: mockTo,
      message: 'Hi', response_format: 'audio' });
    expect(result.success).toBe(false);
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
    expect(getOutstandClient).not.toHaveBeenCalled();
  });
  it('pins an approved audio message to its saved connection instead of the first sender', async () => {
    mockedSupabase.maybeSingle.mockResolvedValue({ data: { custom_data: { connection_id: 'chosen' } } });
    jest.mocked(resolveAudioRouting).mockResolvedValueOnce({ kind: 'zavu', connectionId: 'chosen', senderId: 'chosen-sender' });
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { id: 'other', type: 'messenger', zavu_sender_id: 'other-sender' },
      { id: 'chosen', type: 'messenger', zavu_sender_id: 'chosen-sender' },
    ] } }, error: null });
    jest.mocked(deliverExplicitAudio).mockResolvedValueOnce('audio-id');
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'messenger', to: mockTo,
      message: 'Hi', response_format: 'audio', message_id: 'saved', conversation_id: 'conversation' })).toMatchObject({ success: true });
    expect(deliverExplicitAudio).toHaveBeenCalledWith(expect.objectContaining({
      sender: audioSenderIdentity({ provider: 'zavu', senderId: 'chosen-sender' }),
    }));
  });

  it.each([
    { success: false, message: { id: 'failed-id', status: 'failed' } },
    { message: { id: 'failed-id', status: 'failed' } },
    { success: false, message: { id: 'rejected-id', status: 'queued' } },
    { message: { id: 'unknown-id' } },
    { message: { status: 'sent' } },
  ])('never treats a rejected or unconfirmed audio response as sent: %j', async providerResult => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: 'telegram', zavu_sender_id: mockSenderId },
    ] } }, error: null });
    jest.mocked(deliverExplicitAudio).mockImplementationOnce(async params => params.dispatch({
      audioUrl: 'https://assets.example.test/reply.mp3', mimeType: 'audio/mpeg',
    }));
    jest.mocked(zavuClient.sendChannelMessage).mockResolvedValue(providerResult);
    const result = await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message: 'Hi', response_format: 'audio', message_id: 'saved', conversation_id: 'conversation' });
    expect(result.success).toBe(false);
    expect(result.messageId).toBeUndefined();
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: `audio-delivery:${mockSiteId}:saved`, messageType: 'audio',
    }));
  });

  it.each(['queued', 'sending', 'sent', 'delivered', 'read'])('recognizes provider acceptance for audio state %s', async status => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { type: 'messenger', zavu_sender_id: mockSenderId },
    ] } }, error: null });
    jest.mocked(deliverExplicitAudio).mockImplementationOnce(async params => params.dispatch({
      audioUrl: 'https://assets.example.test/reply.mp3', mimeType: 'audio/mpeg',
    }));
    jest.mocked(zavuClient.sendChannelMessage).mockResolvedValue({ message: { id: 'accepted-id', status } });
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'messenger', to: mockTo,
      message: 'Hi', response_format: 'audio', message_id: 'saved', conversation_id: 'conversation' }))
      .toMatchObject({ success: true, messageId: 'accepted-id' });
  });
  it('resolves an unbound manual message to its conversation account instead of the first available sender', async () => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { id: 'first', type: 'telegram', zavu_sender_id: 'first-sender' },
      { id: 'conversation-account', type: 'telegram', zavu_sender_id: 'conversation-sender' },
    ] } }, error: null });
    jest.mocked(resolveAudioRouting).mockResolvedValueOnce({ kind: 'zavu', connectionId: 'conversation-account', senderId: 'conversation-sender' });
    jest.mocked(deliverExplicitAudio).mockResolvedValueOnce('audio-id');
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message: 'Hi', response_format: 'audio', message_id: 'manual', conversation_id: 'conversation' })).toMatchObject({ success: true });
    expect(resolveAudioRouting).toHaveBeenCalledWith({ siteId: mockSiteId, channel: 'telegram',
      conversationId: 'conversation', connectionId: undefined });
    expect(deliverExplicitAudio).toHaveBeenCalledWith(expect.objectContaining({
      sender: audioSenderIdentity({ provider: 'zavu', senderId: 'conversation-sender' }),
    }));
  });
  it('does not synthesize or default to another sender when audio routing is ambiguous', async () => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { id: 'first', type: 'telegram', zavu_sender_id: 'first-sender' },
      { id: 'second', type: 'telegram', zavu_sender_id: 'second-sender' },
    ] } }, error: null });
    jest.mocked(resolveAudioRouting).mockRejectedValueOnce(new Error('Audio sender is ambiguous'));
    const result = await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message: 'Hi', response_format: 'audio', message_id: 'manual', conversation_id: 'conversation' });
    expect(result.success).toBe(false);
    expect(deliverExplicitAudio).not.toHaveBeenCalled();
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });
  it.each([false, true])('uses the pinned template path when WhatsApp audio cannot use the window (already pending: %s)', async alreadyPending => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { id: 'selected-wa', type: 'whatsapp', zavu_sender_id: 'selected-sender' },
    ] } }, error: null });
    mockedSupabase.maybeSingle.mockResolvedValue({ data: { custom_data: { connection_id: 'selected-wa',
      ...(alreadyPending ? { template_delivery: { state: 'pending' } } : {}) } } });
    jest.mocked(resolveAudioRouting).mockResolvedValueOnce({ kind: 'zavu', connectionId: 'selected-wa', senderId: 'selected-sender' });
    jest.mocked(WhatsAppTemplateService.checkResponseWindow).mockResolvedValue({ withinWindow: alreadyPending });
    const pending = { success: true as const, template_pending: true, template_used: false,
      status: 'template_pending' as const, delivery_format: 'template' as const, requested_response_format: 'audio' as const,
      template_id: 'template', message_id: 'saved' };
    jest.mocked(deliverZavuTemplate).mockResolvedValueOnce(pending);
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'whatsapp', to: mockTo,
      message: 'Hola', response_format: 'audio', message_id: 'saved', conversation_id: 'conversation' }))
      .toMatchObject({ success: true, templateDelivery: pending });
    expect(deliverZavuTemplate).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'selected-wa',
      senderId: 'selected-sender', messageId: 'saved', text: 'Hola' }));
    expect(deliverExplicitAudio).not.toHaveBeenCalled();
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });
  it('rejects inconsistent sender snapshots rather than preparing for the stale account', async () => {
    mockedSupabase.single.mockResolvedValue({ data: { channels: { connections: [
      { id: 'same-connection', type: 'telegram', zavu_sender_id: 'previous-sender' },
    ] } }, error: null });
    jest.mocked(resolveAudioRouting).mockResolvedValueOnce({ kind: 'zavu', connectionId: 'same-connection', senderId: 'new-sender' });
    const result = await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo,
      message: 'Hi', response_format: 'audio', message_id: 'manual', conversation_id: 'conversation' });
    expect(result.success).toBe(false);
    expect(deliverExplicitAudio).not.toHaveBeenCalled();
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

});
