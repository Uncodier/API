import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assistantResponseStream } from '../response-stream';

jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn() } }));

const actor = { userId: 'actor', siteId: 'site', requestId: 'request' };
const failed = { runId: 'operational-run', status: Promise.resolve('failed'),
  get returnValue(): Promise<never> { throw new Error('Private workflow diagnostic'); } };

it.each([
  [{ status: 'paused', reason: 'provider_unavailable' }, null, 'paused', 'ASSISTANT_INTERRUPTED_PAUSED'],
  [{ status: 'paused', reason: 'checkpoint_rejected' }, null, 'paused', 'ASSISTANT_CHECKPOINT_REJECTED'],
  [{ status: 'paused', reason: 'private diagnostic' }, null, 'paused', 'ASSISTANT_WORKFLOW_PAUSED'],
  [{ status: 'completed' }, null, 'completed', 'conversation_completed'],
  [{ status: 'running' }, null, 'unconfirmed', 'ASSISTANT_STATUS_UNAVAILABLE'],
  [{ status: 'failed' }, null, 'unconfirmed', 'ASSISTANT_STATUS_UNAVAILABLE'],
  [{ status: 'stopped' }, null, 'unconfirmed', 'ASSISTANT_STATUS_UNAVAILABLE'],
  [{ status: 'cancelled' }, null, 'unconfirmed', 'ASSISTANT_STATUS_UNAVAILABLE'],
  [{ status: 'private diagnostic' }, null, 'unconfirmed', 'ASSISTANT_STATUS_UNAVAILABLE'],
  [null, null, 'unconfirmed', 'ASSISTANT_STATUS_UNAVAILABLE'],
  [{ status: 'completed' }, { message: 'private diagnostic' }, 'unconfirmed', 'ASSISTANT_STATUS_UNAVAILABLE'],
  [null, new Error('private diagnostic'), 'unconfirmed', 'ASSISTANT_STATUS_UNAVAILABLE'],
])('reconciles failed run with exact original action (%j, %j)', async (data, error, type, code) => {
  const diagnostic = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const read = jest.fn(async () => { if (error instanceof Error) throw error; return { data, error }; });
    const query = { eq: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(), abortSignal: jest.fn().mockReturnThis(), maybeSingle: read };
    jest.mocked(supabaseAdmin.from).mockReturnValue(query as never);
    const text = await assistantResponseStream(failed, 'instance', 'action', { actor }).text();
    const events = text.trim().split('\n\n').map(frame => JSON.parse(frame.split('\ndata: ')[1]));
    expect(events.map(e => e.type)).toEqual(['accepted', type]);
    expect(events[1]).toMatchObject({ run_id: failed.runId, user_log_id: 'action', instance_id: 'instance', success: type === 'completed' });
    expect(text).toContain(String(code));
    expect(text).not.toMatch(/private diagnostic|assistant_response|event: error|retry|try again/i);
    expect(query.select).toHaveBeenCalledWith('status:details->>status,reason:details->>recovery_pause_reason');
    expect(query.eq.mock.calls).toEqual(expect.arrayContaining(Object.entries({ id: 'action', instance_id: 'instance', site_id: 'site', user_id: 'actor',
      log_type: 'user_action', trusted_user_action: true, 'details->>prompt_source': 'assistant_route', 'details->>request_id': 'request' })));
    expect(read).toHaveBeenCalledTimes(1);
    expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('failed workflow'), { runId: failed.runId, userLogId: 'action' });
  } finally { diagnostic.mockRestore(); }
});

it('hands off neutrally and closes a stalled checkpoint lookup at the stream deadline', async () => {
  jest.useFakeTimers();
  const diagnostic = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    let settle!: (value: unknown) => void;
    const query = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), abortSignal: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn(() => new Promise(resolve => { settle = resolve; })) };
    jest.mocked(supabaseAdmin.from).mockReturnValue(query as never);
    const reader = assistantResponseStream(failed, 'instance', 'action', { actor, timeoutMs: 100 }).body!.getReader();
    await reader.read();
    expect(query.maybeSingle).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(100);
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: unconfirmed');
    expect((await reader.read()).done).toBe(true);
    expect(query.abortSignal.mock.calls[0][0].aborted).toBe(true);
    settle({ data: { status: 'completed' }, error: null });
    await reader.closed;
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); diagnostic.mockRestore(); }
});