import { assistantResponseStream } from '../response-stream';
import { interruptedPauseMessage, type InterruptedPauseReason } from '../interrupted-pause-policy';

const decode = (value?: Uint8Array) => new TextDecoder().decode(value);
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

describe('assistant lifecycle SSE', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('acknowledges the persisted log immediately then sends completion', async () => {
    let complete!: (value: string) => void;
    const run = { runId: 'run', status: new Promise<string>(resolve => { complete = resolve; }),
      returnValue: Promise.resolve({ assistant_response: 'Answer' }) };
    const response = assistantResponseStream(run, 'instance', 'user-log');
    expect(response.headers.get('X-Assistant-Stream-Version')).toBe('1');
    const reader = response.body!.getReader();
    expect(decode((await reader.read()).value)).toContain('"user_log_id":"user-log"');
    complete('completed');
    expect(decode((await reader.read()).value)).toContain('"assistant_response":"Answer"');
    expect((await reader.read()).done).toBe(true);
  });

  it.each([['failed', 'unconfirmed'], ['cancelled', 'error']])('reports %s even without a log or a workflow writable stream', async (status, event) => {
    const run = { runId: 'run', status: Promise.resolve(status), get returnValue(): Promise<unknown> {
      throw new Error('Must not poll failed returnValue');
    } };
    const text = await assistantResponseStream(run, 'instance', 'log').text();
    expect(text).toContain('event: accepted');
    expect(text).toContain(`event: ${event}`);
    expect(text).not.toContain('event: completed');
  });

  it('does not report an exhausted plan as successful completion', async () => {
    const text = await assistantResponseStream({ runId: 'run', status: Promise.resolve('completed'),
      returnValue: Promise.resolve({ success: false, execution_status: 'exhausted' }) }, 'instance', 'log').text();
    expect(text).toContain('ASSISTANT_WORKFLOW_INCOMPLETE');
    expect(text).not.toContain('event: completed');
  });

  it.each(['PLAN_START_NOT_CONFIRMED', 'PLAN_CONTINUATION_UNAVAILABLE', 'PLAN_OWNERSHIP_UNAVAILABLE', 'PLAN_RECONCILIATION_REQUIRED', 'PLAN_CONTEXT_OVERFLOW'])(
    'reports %s as a scoped paused turn, not a completed plan step', async code => {
      const text = await assistantResponseStream({ runId: 'run', status: Promise.resolve('completed'),
        returnValue: Promise.resolve({ success: false, execution_status: 'paused', code, message: 'private detail' }) }, 'instance', 'log').text();
      expect(text).toContain('event: paused');
      const frames = text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      expect(frames.at(-1)).toMatchObject({ type: 'paused', run_id: 'run', instance_id: 'instance', user_log_id: 'log',
        execution_status: 'paused', success: false, error: { code, message: expect.any(String) } });
      expect(text).not.toContain('private detail'); expect(text).not.toContain('event: completed');
    });

  it('reports a definite private-context pause without exposing error details or suggesting a retry', async () => {
    const text = await assistantResponseStream({ runId: 'run', status: Promise.resolve('completed'),
      returnValue: Promise.resolve({ success: false, execution_status: 'paused', code: 'ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE', message: 'private detail' }) }, 'instance', 'log').text();
    expect(text).toContain('ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE');
    expect(text).not.toContain('private detail');
    expect(text).not.toContain('ASSISTANT_WORKFLOW_INCOMPLETE');
  });

  it.each([
    ['paused', 'ASSISTANT_CHECKPOINT_REJECTED', 'ASSISTANT_CHECKPOINT_REJECTED'],
    ['superseded', undefined, 'ASSISTANT_WORKFLOW_SUPERSEDED'],
  ])('does not deliver or expose a rejected result: %s', async (execution_status, code, expected) => {
    const text = await assistantResponseStream({runId: 'run', status: Promise.resolve('completed'),
      returnValue: Promise.resolve({success: false, execution_status, code, message: 'raw tool content'})}, 'instance', 'log').text();
    expect(text).toContain(expected);
    expect(text).not.toContain('event: completed');
    expect(text).not.toContain('raw tool content');
  });

  it.each<InterruptedPauseReason>(['provider_unavailable', 'execution_interrupted', 'recovery_exhausted', 'context_unavailable'])(
    'uses the timeline notice for %s, not a generic error or a successful result', async reason => {
      const text = await assistantResponseStream({ runId: 'run', status: Promise.resolve('completed'),
        returnValue: Promise.resolve({ execution_status: 'paused', code: 'ASSISTANT_INTERRUPTED_PAUSED', reason,
          message: 'discarded diagnostic', assistant_response: 'undelivered output' }) }, 'instance', 'log').text();
      expect(text).toContain('event: paused');
      expect(text).toContain(interruptedPauseMessage(reason));
      expect(text).toContain('"success":false');
      expect(text).not.toMatch(/event: (completed|error)|discarded diagnostic|undelivered output|try again|retry|background/i);
    },
  );

  it.each(['ASSISTANT_EVIDENCE_DELIVERED', 'PLAN_START_NOT_CONFIRMED', 'UNKNOWN_PRIVATE_CODE'])('reports semantic pause without exposing %s payload', async code => {
    const text = await assistantResponseStream({ runId: 'run', status: Promise.resolve('completed'),
      returnValue: Promise.resolve({ success: false, execution_status: 'paused', code, reason: 'private diagnostic',
        assistant_response: 'private sample' }) }, 'instance', 'log').text();
    expect(text).toContain('event: paused');
    expect(text).toContain(code === 'UNKNOWN_PRIVATE_CODE' ? 'ASSISTANT_WORKFLOW_PAUSED' : code);
    if (code === 'PLAN_START_NOT_CONFIRMED') expect(text).toContain('No plan step was confirmed.');
    expect(text).not.toMatch(/private sample|private diagnostic|UNKNOWN_PRIVATE_CODE|event: completed/);
  });

  it('reports the credit-specific error and renewal date, then reaches EOF', async () => {
    const text = await assistantResponseStream({ runId: 'run', status: Promise.resolve('completed'),
      returnValue: Promise.resolve({ success: false, code: 'INSUFFICIENT_CREDITS', execution_status: 'paused',
        message: 'Tus créditos se han agotado.', next_credit_reset_at: '2026-11-01T00:00:00.000Z' }) }, 'instance', 'log').text();
    expect(text).toContain('event: error');
    expect(text).toContain('INSUFFICIENT_CREDITS');
    expect(text).toContain('Tus créditos se han agotado.');
    expect(text).toContain('2026-11-01T00:00:00.000Z');
    expect(text).not.toContain('event: completed');
    expect(text).not.toContain('ASSISTANT_WORKFLOW_INCOMPLETE');
  });

  it('reports a background continuation honestly rather than a successful answer', async () => {
    const text = await assistantResponseStream({ runId: 'run', status: Promise.resolve('completed'),
      returnValue: Promise.resolve({ success: false, execution_status: 'continuing' }) }, 'instance', 'log').text();
    expect(text).toContain('ASSISTANT_WORKFLOW_CONTINUING');
    expect(text).toContain('continuing in the background');
    expect(text).not.toContain('event: completed');
  });

  it('redacts status lookup failures and closes the connection', async () => {
    const run = { runId: 'run', get status(): Promise<string> { throw new Error('SECRET_PROVIDER_RESPONSE'); },
      returnValue: Promise.resolve(null) };
    const text = await assistantResponseStream(run, 'instance', 'log').text();
    expect(text).toContain('ASSISTANT_STATUS_UNAVAILABLE');
    expect(text).not.toContain('SECRET_PROVIDER_RESPONSE');
  });

  it('does not claim a pause, failure or completion if the status write was unconfirmed', async () => {
    const text = await assistantResponseStream({ runId: 'run', status: Promise.resolve('completed'),
      returnValue: Promise.resolve({ execution_status: 'unconfirmed', message: 'private write diagnostic' }) }, 'instance', 'log').text();
    expect(text).toContain('ASSISTANT_STATUS_UNAVAILABLE');
    expect(text).not.toMatch(/event: (paused|completed)|did not finish|private write diagnostic|try again|retry/i);
  });

  it('stops polling after the client cancels without cancelling the durable workflow', async () => {
    jest.useFakeTimers();
    const getStatus = jest.fn().mockResolvedValue('running');
    const run = { runId: 'run', get status() { return getStatus(); }, returnValue: Promise.resolve(null) };
    const reader = assistantResponseStream(run, 'instance', 'log').body!.getReader();
    await reader.read();
    await flush();
    await reader.cancel();
    await jest.advanceTimersByTimeAsync(100_000);
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('sends a visible timeout even if status never settles', async () => {
    jest.useFakeTimers();
    const run = { runId: 'run', status: new Promise<string>(() => {}), returnValue: Promise.resolve(null) };
    const reader = assistantResponseStream(run, 'instance', 'log', { timeoutMs: 100 }).body!.getReader();
    await reader.read();
    await jest.advanceTimersByTimeAsync(100);
    expect(decode((await reader.read()).value)).toContain('ASSISTANT_RESPONSE_TIMEOUT');
    expect((await reader.read()).done).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('closes on a request abort and ignores late status results', async () => {
    jest.useFakeTimers();
    const controller = new AbortController();
    let resolve!: (value: string) => void;
    const run = { runId: 'run', status: new Promise<string>(done => { resolve = done; }), returnValue: Promise.resolve(null) };
    const reader = assistantResponseStream(run, 'instance', 'log', { signal: controller.signal }).body!.getReader();
    await reader.read();
    controller.abort();
    resolve('completed');
    await flush();
    expect((await reader.read()).done).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ['completed', { assistant_response: 'Answer' }, 'completed'],
    ['completed', { success: false, execution_status: 'exhausted' }, 'error'],
    ['completed', { success: false, execution_status: 'continuing' }, 'continuing'],
    ['completed', { success: false, execution_status: 'paused' }, 'paused'],
    ['completed', { success: false, execution_status: 'needs_input', assistant_response: 'Which account?' }, 'completed'],
    ['completed', { success: false, execution_status: 'progress_report', assistant_response: 'Collected the inventory; reconciliation is still pending.' }, 'completed'],
    ['completed', { success: false, execution_status: 'failed', assistant_response: 'No authorized source was available.' }, 'completed'],
    ['completed', { success: false, execution_status: 'cancelled', resumable: false, assistant_response: 'The plan is no longer needed.' }, 'completed'],
    ['failed', null, 'unconfirmed'],
    ['cancelled', null, 'error'],
  ])('reaches actual EOF and releases observation resources for %s / %j', async (status, result, terminal) => {
    jest.useFakeTimers();
    const abort = new AbortController();
    const removeListener = jest.spyOn(abort.signal, 'removeEventListener');
    const getStatus = jest.fn().mockResolvedValue(status);
    const getReturnValue = jest.fn().mockResolvedValue(result);
    const cancelRun = jest.fn();
    const run = {
      runId: 'run',
      get status() { return getStatus(); },
      get returnValue() { return getReturnValue(); },
      cancel: cancelRun,
    };
    const reader = assistantResponseStream(run, 'instance', 'log', { signal: abort.signal }).body!.getReader();
    expect(decode((await reader.read()).value)).toContain('event: accepted');
    const terminalText = decode((await reader.read()).value);
    expect(terminalText).toContain(`event: ${terminal}`);
    if (result && 'execution_status' in result && 'assistant_response' in result &&
        ['needs_input', 'progress_report', 'failed', 'cancelled'].includes(result.execution_status)) {
      const data = terminalText.split('\n').find(line => line.startsWith('data: '))!;
      expect(JSON.parse(data.slice(6))).toMatchObject({ type: 'completed', success: true, data: result });
    }
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    await expect(reader.closed).resolves.toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
    abort.abort();
    await jest.advanceTimersByTimeAsync(800_000);
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(getReturnValue).toHaveBeenCalledTimes(status === 'completed' ? 1 : 0);
    expect(cancelRun).not.toHaveBeenCalled();
  });

  it('releases EOF on timeout while returnValue is pending and ignores its late completion', async () => {
    jest.useFakeTimers();
    let complete!: (value: unknown) => void;
    const getReturnValue = jest.fn(() => new Promise(resolve => { complete = resolve; }));
    const run = {
      runId: 'run', status: Promise.resolve('completed'),
      get returnValue() { return getReturnValue(); },
    };
    const reader = assistantResponseStream(run, 'instance', 'log', { timeoutMs: 100 }).body!.getReader();
    await reader.read();
    await flush();
    expect(getReturnValue).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(100);
    expect(decode((await reader.read()).value)).toContain('ASSISTANT_RESPONSE_TIMEOUT');
    expect((await reader.read()).done).toBe(true);
    complete({ assistant_response: 'Late answer must not reopen the stream' });
    await flush();
    await expect(reader.closed).resolves.toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });
});