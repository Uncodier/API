import { ChannelSendService, sanitizeZavuRecipient, mockedSupabase, zavuClient, getOutstandClient, authorizeOutstandConversation, assertAutomationSendAllowed, mockSiteId } from './channel-send.fixture';

describe('Instagram replies', () => {
  it.each(['image', 'video'] as const)('sends Instagram media-only %s as native media_urls after authorization', async message_type => {
    const query: Record<string, jest.Mock> = {};
    query.select = jest.fn(() => query);
    query.eq = jest.fn(() => query);
    query.maybeSingle = jest.fn(async () => ({ data: { custom_data: { outstand_conversation_id: 'outstand-dm' } }, error: null }));
    mockedSupabase.from.mockReturnValueOnce(query);
    const sendConversationMessage = jest.fn(async () => ({ success: true, message: { id: 'media-dm' } }));
    jest.mocked(getOutstandClient).mockReturnValue({ sendConversationMessage } as any);
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'instagram', to: 'user',
      conversation_id: 'local-dm', message_type, media_url: 'https://assets.example.test/media' }))
      .toEqual({ success: true, messageId: 'media-dm', provider: 'outstand' });
    expect(sendConversationMessage).toHaveBeenCalledWith('outstand-dm', { media_urls: ['https://assets.example.test/media'] }, mockSiteId);
    expect(authorizeOutstandConversation).toHaveBeenCalled();
    expect(query.eq).toHaveBeenCalledWith('site_id', mockSiteId);
    expect(assertAutomationSendAllowed).toHaveBeenCalledTimes(2);
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('rejects Instagram media when the saved conversation is a comment, never falling back to a public reply', async () => {
    const query: Record<string, jest.Mock> = {};
    query.select = jest.fn(() => query);
    query.eq = jest.fn(() => query);
    query.maybeSingle = jest.fn(async () => ({ data: { custom_data: { source: 'outstand_comment' } }, error: null }));
    mockedSupabase.from.mockReturnValueOnce(query);
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'instagram', to: 'user',
      message: 'Never send as a comment', conversation_id: 'local-comment', message_type: 'image', media_url: 'https://assets.example.test/a.jpg' }))
      .toMatchObject({ success: false, status: 400 });
    expect(getOutstandClient).not.toHaveBeenCalled();
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
    expect(mockedSupabase.from).toHaveBeenCalledTimes(1);
  });

  it('sends an Instagram DM when the conversation has Outstand DM metadata', async () => {
    const conversationQuery: Record<string, jest.Mock> = {};
    conversationQuery.select = jest.fn(() => conversationQuery);
    conversationQuery.eq = jest.fn(() => conversationQuery);
    conversationQuery.maybeSingle = jest.fn(async () => ({
      data: {
        custom_data: {
          source: 'outstand_dm',
          outstand_conversation_id: 'outstand-conversation-1',
        },
      },
      error: null,
    }));
    (mockedSupabase.from as jest.Mock).mockReturnValueOnce(conversationQuery);

    const sendConversationMessage = jest.fn(async () => ({
      success: true,
      message: { id: 'outstand-message-1' },
    }));
    (getOutstandClient as jest.Mock).mockReturnValue({ sendConversationMessage });

    const result = await ChannelSendService.sendMessage({
      site_id: mockSiteId,
      channel: 'instagram',
      to: 'instagram-user',
      message: 'Reply by DM',
      conversation_id: 'local-conversation-id',
    });

    expect(result).toEqual({
      success: true,
      messageId: 'outstand-message-1',
      provider: 'outstand',
    });
    expect(sendConversationMessage).toHaveBeenCalledWith(
      'outstand-conversation-1',
      { content: 'Reply by DM' },
      mockSiteId,
    );
    expect(authorizeOutstandConversation).toHaveBeenCalledWith(
      expect.anything(),
      'outstand-conversation-1',
      mockSiteId,
    );
  });
});

describe('sanitizeZavuRecipient', () => {
  it('strips +52 so a 10-digit Telegram id that was stored as MX phone is restored', () => {
    expect(sanitizeZavuRecipient('+521888278689')).toBe('1888278689');
  });

  it('strips a generic + prefix', () => {
    expect(sanitizeZavuRecipient('+1888278689')).toBe('1888278689');
  });

  it('leaves a raw chat id unchanged', () => {
    expect(sanitizeZavuRecipient('1888278689')).toBe('1888278689');
  });
});