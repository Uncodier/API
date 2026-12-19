import { ChannelSendService, mockedSupabase, zavuClient, longReplyAudio, mockSiteId, mockTo, mockMessage, mockSenderId } from './channel-send.fixture';

describe('ChannelSendService', () => {
  it('cannot implicitly use a sole paid channel while monthly billing is attached', async () => {
    mockedSupabase.rpc.mockReturnValue({ abortSignal: async () => ({ data: {
      effective_plan: 'commission', legacy_channels_allowed: false, social_media: [], channels: { connections: [
        { type: 'telegram', status: 'connected', id: 'paid', license_suspended: false, zavu_sender_id: mockSenderId },
      ] },
    } }) });
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo, message: 'Hi' }))
      .toMatchObject({ success: false, status: 403 });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('should successfully send a telegram message when settings exist', async () => {
    // Setup mock supabase response
    (mockedSupabase.single as jest.Mock).mockResolvedValue({
      data: {
        channels: {
          connections: [
            { type: 'telegram', zavu_sender_id: mockSenderId }
          ]
        }
      },
      error: null
    });

    // Setup mock Zavu response
    (zavuClient.sendChannelMessage as jest.Mock).mockResolvedValue({
      message: { id: 'msg_123' }
    });

    const result = await ChannelSendService.sendMessage({
      site_id: mockSiteId,
      channel: 'telegram',
      to: mockTo,
      message: mockMessage
    });

    expect(result.success).toBe(true);
    expect(result.messageId).toBe('msg_123');
    
    // Verify DB query
    expect(mockedSupabase.rpc).toHaveBeenCalledWith('get_site_licensed_resources', { p_site_id: mockSiteId });
    expect(mockedSupabase.from).not.toHaveBeenCalled();
    
    // Verify Zavu call with correct senderId
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith({
      to: mockTo,
      text: mockMessage,
      channel: 'telegram',
      senderId: mockSenderId,
      subject: undefined
    });
  });

  it.each(['license_suspended', 'disconnected'])('does not execute an unavailable %s sender', async status => {
    mockedSupabase.single.mockResolvedValue({ error: null, data: { channels: { connections: [
      { id: 'chosen', type: 'telegram', zavu_sender_id: mockSenderId, status, license_suspended: status === 'license_suspended' },
    ] } } });
    const result = await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo, message: mockMessage });
    expect(result.success).toBe(false);
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('rechecks license after audio preparation, preventing an expired sender from sending', async () => {
    mockedSupabase.single.mockResolvedValueOnce({ error: null, data: { channels: { connections: [
      { id: 'chosen', type: 'telegram', status: 'connected', zavu_sender_id: mockSenderId },
    ] } } }).mockResolvedValueOnce({ error: null, data: { channels: { connections: [
      { id: 'chosen', type: 'telegram', status: 'license_suspended', license_suspended: true, zavu_sender_id: mockSenderId },
    ] } } });
    const result = await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo, message: mockMessage });
    expect(result.success).toBe(false);
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses the first licensed Telegram sender in stored order (first suspended: %s)', async suspended => {
    const connections = [
      { id: 'first', type: 'telegram', status: 'connected', zavu_sender_id: 'first-sender', license_suspended: suspended },
      { id: 'second', type: 'telegram', status: 'connected', zavu_sender_id: 'second-sender', license_suspended: false },
    ];
    mockedSupabase.rpc.mockImplementation(() => ({ abortSignal: async () => ({ error: null, data: {
      legacy_channels_allowed: true, effective_plan: 'foundry', social_media: [], channels: { connections },
    } }) }));
    (zavuClient.sendChannelMessage as jest.Mock).mockResolvedValue({ message: { id: 'accepted' } });
    const result = await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo, message: mockMessage });
    expect(result).toMatchObject({ success: true, messageId: 'accepted' });
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith(expect.objectContaining({
      senderId: suspended ? 'second-sender' : 'first-sender',
    }));
    expect(mockedSupabase.rpc).toHaveBeenCalledTimes(2);
    expect(mockedSupabase.from).not.toHaveBeenCalled();
  });

  it('denies Telegram when all connected senders are license suspended', async () => {
    const connections = ['first', 'second'].map(id => ({
      id, type: 'telegram', status: 'connected', zavu_sender_id: `${id}-sender`, license_suspended: true,
    }));
    mockedSupabase.rpc.mockReturnValue({ abortSignal: async () => ({ error: null, data: {
      legacy_channels_allowed: true, effective_plan: 'commission', social_media: [], channels: { connections },
    } }) });
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo, message: mockMessage }))
      .toMatchObject({ success: false });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('does not switch to a second licensed sender when the first expires during audio preparation', async () => {
    const connections = ['first', 'second'].map(id => ({
      id, type: 'telegram', status: 'connected', zavu_sender_id: `${id}-sender`, license_suspended: false,
    }));
    mockedSupabase.rpc.mockImplementation(() => ({ abortSignal: async () => ({ error: null, data: {
      legacy_channels_allowed: true, effective_plan: 'foundry', social_media: [], channels: { connections },
    } }) }));
    jest.spyOn(longReplyAudio, 'tryPrepareLongReplyAudio').mockImplementationOnce(async () => {
      connections[0].license_suspended = true;
      return { audioUrl: 'https://example.test/audio.mp3', mimeType: 'audio/mpeg' };
    });
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo, message: mockMessage }))
      .toMatchObject({ success: false, status: 403 });
    expect(longReplyAudio.tryPrepareLongReplyAudio).toHaveBeenCalled();
    expect(mockedSupabase.rpc).toHaveBeenCalledTimes(2);
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it.each(['active', 'synced'])('does not accept non-voice provider status %s', async status => {
    mockedSupabase.single.mockResolvedValue({ error: null, data: { channels: { connections: [
      { id: 'first', type: 'telegram', status, zavu_sender_id: mockSenderId, license_suspended: false },
    ] } } });
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo, message: mockMessage }))
      .toMatchObject({ success: false });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('skips a protected manually disabled sender before audio preparation', async () => {
    mockedSupabase.single.mockResolvedValue({ error: null, data: { channels: { connections: [
      { id: 'first', type: 'telegram', zavu_sender_id: 'disabled', _license: { manually_disabled: true } },
      { id: 'second', type: 'telegram', zavu_sender_id: mockSenderId },
    ] } } });
    expect((await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo, message: mockMessage })).success).toBe(true);
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith(expect.objectContaining({ senderId: mockSenderId }));
  });

  it('manual disable after audio preparation stops the pinned provider dispatch', async () => {
    const connections = [{ id: 'chosen', type: 'telegram', status: 'connected',
      zavu_sender_id: mockSenderId, license_suspended: false, _license: { manually_disabled: false } }];
    mockedSupabase.rpc.mockImplementation(() => ({ abortSignal: async () => ({ error: null, data: {
      legacy_channels_allowed: true, effective_plan: 'engine', social_media: [], channels: { connections },
    } }) }));
    jest.spyOn(longReplyAudio, 'tryPrepareLongReplyAudio').mockImplementationOnce(async () => {
      connections[0]._license.manually_disabled = true;
      return null;
    });
    expect(await ChannelSendService.sendMessage({ site_id: mockSiteId, channel: 'telegram', to: mockTo, message: mockMessage }))
      .toMatchObject({ success: false, status: 403 });
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('should successfully send a long message as audio if tryPrepareLongReplyAudio returns an audio URL', async () => {
    (mockedSupabase.single as jest.Mock).mockResolvedValue({
      data: {
        channels: {
          connections: [
            { type: 'telegram', zavu_sender_id: mockSenderId }
          ]
        }
      },
      error: null
    });

    (zavuClient.sendChannelMessage as jest.Mock).mockResolvedValue({
      message: { id: 'msg_123' }
    });

    jest.spyOn(longReplyAudio, 'tryPrepareLongReplyAudio').mockResolvedValueOnce({
      audioUrl: 'https://example.com/audio.mp3',
      mimeType: 'audio/mpeg'
    });

    const result = await ChannelSendService.sendMessage({
      site_id: mockSiteId,
      channel: 'telegram',
      to: mockTo,
      message: 'a'.repeat(500)
    });

    expect(result.success).toBe(true);
    expect(result.messageId).toBe('msg_123');
    
    // Verify Zavu call with correct senderId and audio payload
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith({
      to: mockTo,
      channel: 'telegram',
      senderId: mockSenderId,
      messageType: 'audio',
      content: { mediaUrl: 'https://example.com/audio.mp3', mimeType: 'audio/mpeg' },
      subject: undefined
    });
  });

  it('should return error if no sender is configured for the channel', async () => {
    (mockedSupabase.single as jest.Mock).mockResolvedValue({
      data: {
        channels: {
          connections: []
        }
      },
      error: null
    });

    const result = await ChannelSendService.sendMessage({
      site_id: mockSiteId,
      channel: 'messenger',
      to: mockTo,
      message: mockMessage
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('No sender configured');
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('should return error if site settings fetch fails', async () => {
    (mockedSupabase.single as jest.Mock).mockResolvedValue({
      data: null,
      error: new Error('DB Error')
    });

    const result = await ChannelSendService.sendMessage({
      site_id: mockSiteId,
      channel: 'telegram',
      to: mockTo,
      message: mockMessage
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('current license');
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('should return error if required params are missing', async () => {
    const result = await ChannelSendService.sendMessage({
      site_id: '',
      channel: 'telegram',
      to: mockTo,
      message: mockMessage
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('required');
    expect(mockedSupabase.from).not.toHaveBeenCalled();
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('should resolve whatsapp sender and send with subject omitted', async () => {
    (mockedSupabase.single as jest.Mock).mockResolvedValue({
      data: {
        channels: {
          connections: [{ type: 'whatsapp', zavu_sender_id: mockSenderId }],
        },
      },
      error: null,
    });

    (zavuClient.sendChannelMessage as jest.Mock).mockResolvedValue({
      message: { id: 'wa_1' },
    });

    const result = await ChannelSendService.sendMessage({
      site_id: mockSiteId,
      channel: 'whatsapp',
      to: '+5215550001111',
      message: mockMessage,
    });

    expect(result.success).toBe(true);
    expect(result.messageId).toBe('wa_1');
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith({
      to: '+5215550001111',
      text: mockMessage,
      channel: 'whatsapp',
      senderId: mockSenderId,
      subject: undefined,
    });
  });

  it('should resolve email sender and pass subject', async () => {
    (mockedSupabase.single as jest.Mock).mockResolvedValue({
      data: {
        channels: {
          connections: [{ type: 'email', zavu_sender_id: mockSenderId }],
        },
      },
      error: null,
    });

    (zavuClient.sendChannelMessage as jest.Mock).mockResolvedValue({
      message: { id: 'em_1' },
    });

    const result = await ChannelSendService.sendMessage({
      site_id: mockSiteId,
      channel: 'email',
      to: 'user@example.com',
      message: mockMessage,
      subject: 'Re: Your inquiry',
    });

    expect(result.success).toBe(true);
    expect(result.messageId).toBe('em_1');
    expect(zavuClient.sendChannelMessage).toHaveBeenCalledWith({
      to: 'user@example.com',
      text: mockMessage,
      channel: 'email',
      senderId: mockSenderId,
      subject: 'Re: Your inquiry',
    });
  });

  it('should return error if whatsapp sender is missing', async () => {
    (mockedSupabase.single as jest.Mock).mockResolvedValue({
      data: {
        channels: {
          connections: [{ type: 'telegram', zavu_sender_id: mockSenderId }],
        },
      },
      error: null,
    });

    const result = await ChannelSendService.sendMessage({
      site_id: mockSiteId,
      channel: 'whatsapp',
      to: '+5215550001111',
      message: mockMessage,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('No sender configured');
    expect(zavuClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('should return error if zavu API throws', async () => {
    (mockedSupabase.single as jest.Mock).mockResolvedValue({
      data: {
        channels: { connections: [{ type: 'telegram', zavu_sender_id: mockSenderId }] }
      },
      error: null
    });

    (zavuClient.sendChannelMessage as jest.Mock).mockRejectedValue(new Error('Zavu API failed'));

    const result = await ChannelSendService.sendMessage({
      site_id: mockSiteId,
      channel: 'telegram',
      to: mockTo,
      message: mockMessage
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Zavu API failed');
  });

});
