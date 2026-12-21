import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { FatalError, RetryableError } from '@workflow/errors';
import { APIError } from 'openai/error';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import { execution, recoveryDatabase, scope } from '@/lib/services/robot-instance/test-support/assistant-recovery-fixture';
import { MAX_RECOVERY_MESSAGES_BYTES, PROVIDER_RETRY_OFFSETS_MS, RecoveryError } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { settledTurnRetry, classifySettledTurnFailure, nextProviderRetry, TransientBindingPreflightError } from '../assistant-turn-retry';

let db: ReturnType<typeof recoveryDatabase>;
let recovery: typeof import('@/lib/services/robot-instance/assistant-recovery');
let turn: typeof import('../assistant-turn');
let interactive: typeof import('../interactive-assistant-turn');
let attempt = 1;
let stepNumber = 0;
let loseRetryEvent = false;
let onWake: (() => void) | undefined;
let run: typeof import('../workflow').runAssistantWorkflow;
const core = jest.fn<(...args: any[]) => Promise<any>>();
const complete = jest.fn<(...args: any[]) => Promise<void>>();
const markFailed = jest.fn<(...args: any[]) => Promise<void>>();
const pause = jest.fn<(...args: any[]) => Promise<void>>();
const interruptedPause = jest.fn<(...args: any[]) => Promise<string>>();
const spawn = jest.fn<(...args: any[]) => Promise<boolean>>();

// Model the SDK's durable boundary: successful data survives serialization;
// a step_failed event reaches the workflow as FatalError, not RecoveryError.
const legacyTurn = jest.fn<(...args: any[]) => Promise<any>>(async (context, messages) => {
  try {
    return JSON.parse(JSON.stringify(await turn.processAssistantTurn(context, messages)));
  } catch (error) {
    throw new FatalError(`Assistant step failed: ${(error as Error).message}`);
  } finally {
    // The database recovers before the workflow's ownership check.
    db.error = undefined;
  }
});

// Real storage/step policy; simulate only SDK scheduling and serialization.
const durableTurn = jest.fn<(...args: any[]) => Promise<any>>(async (context, messages, deferredPermitStepId?, deferredAttempt?) => {
  stepNumber++;
  for (attempt = 1; ; attempt++) {
    try {
      return JSON.parse(JSON.stringify(await interactive.processInteractiveAssistantTurn(context, structuredClone(messages), deferredPermitStepId, deferredAttempt)));
    } catch (error) {
      if (!(error instanceof RetryableError) || attempt > interactive.processInteractiveAssistantTurn.maxRetries) throw new FatalError('Step failed');
      if (loseRetryEvent) { loseRetryEvent = false; continue; } // Redelivery before the SDK saved retryAfter.
      jest.spyOn(Date, 'now').mockReturnValue(error.retryAfter.getTime());
    } finally { db.error = undefined; }
  }
});
jest.unstable_mockModule('workflow', () => ({ sleep: async (until: Date) => {
  onWake?.();
  jest.spyOn(Date, 'now').mockReturnValue(until.getTime());
} }));

jest.unstable_mockModule('@/lib/database/supabase-client', () => ({
  supabaseAdmin: { from: (table: string) => db.from(table) },
}));
jest.unstable_mockModule('../interactive-assistant-turn', () => ({ processInteractiveAssistantTurn: durableTurn }));
jest.unstable_mockModule('../interrupted-pause-step', () => ({ pauseInterruptedAssistantStep: interruptedPause }));
jest.unstable_mockModule('../steps', () => ({ bindDirectPromptAgentStep: async () => { throw new Error('Not an interactive turn'); }, prepareAssistantContext: async (_id: string, initialMessage: string) => ({
  instance: {}, initialMessage, customTools: [], imageAssets: [],
  expectedResultsAmount: 1, systemPrompt: 'Original instructions', hasLinkedRequirement: false,
  executionOptions: { instance_id: scope.instanceId, site_id: scope.siteId, user_id: scope.userId },
}) }));
jest.unstable_mockModule('../plan-steps', () => ({
  getContinuedPlanStep: () => { throw new Error('Recovery cannot adopt a plan control receipt'); },
  getActiveInstancePlan: async () => null, getAssistantPlanOwnershipStep: jest.fn(),
  executePlanStep: jest.fn(), acquirePlanExecutionLockStep: jest.fn(), releasePlanExecutionLockStep: jest.fn(),
}));
jest.unstable_mockModule('../persist-and-fail-steps', () => ({
  persistUserMessageStep: jest.fn(), completeUserMessageStep: complete,
  pauseUserMessageStep: pause, markAssistantFailedStep: markFailed, pauseAssistantForCreditsStep: jest.fn(),
}));
jest.unstable_mockModule('../assistant-respawn-steps', () => ({ spawnSilentContinueStep: spawn }));

beforeAll(async () => {
  recovery = await import('@/lib/services/robot-instance/assistant-recovery');
  interactive = loadRuntimeModule<typeof import('../interactive-assistant-turn')>(
    'src/app/api/robots/instance/assistant/interactive-assistant-turn.ts', {
      workflow: { RetryableError, getStepMetadata: () => ({ attempt, stepId: `step-${stepNumber}` }) },
      './assistant-turn-core': { processAssistantTurn: core },
      '@/lib/services/robot-instance/assistant-recovery': recovery,
      '@/lib/services/robot-instance/assistant-recovery-schema': { RecoveryError, PROVIDER_RETRY_OFFSETS_MS },
      './assistant-turn-retry': { classifySettledTurnFailure, nextProviderRetry },
    });
  turn = loadRuntimeModule<typeof import('../assistant-turn')>(
    'src/app/api/robots/instance/assistant/assistant-turn.ts', {
      './assistant-turn-core': { processAssistantTurn: core },
      '@/lib/services/robot-instance/assistant-recovery': recovery,
      '@/lib/services/robot-instance/assistant-recovery-schema': { RecoveryError },
      './assistant-turn-retry': { settledTurnRetry },
      './requirement-host': { readRequirementAssistantHost: () => undefined },
    },
  );
  ({ runAssistantWorkflow: run } = await import('../workflow'));
});
beforeEach(() => {
  jest.clearAllMocks(); core.mockReset(); db = recoveryDatabase(); stepNumber = 0; loseRetryEvent = false; onWake = undefined;
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-18T12:00:00Z'));
  complete.mockImplementation(async (_id, generation) => {
    await recovery.assertAssistantRecoveryActive({ ...scope, generation });
    db.action().details.status = 'completed';
  });
  markFailed.mockImplementation(async () => { db.action().details.status = 'failed'; });
  interruptedPause.mockImplementation(async (_scope, reason) => {
    Object.assign(db.action().details,{status:'paused', recovery_pause_reason:reason}); return 'paused';
  });
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected live request'));
});
afterEach(() => { jest.restoreAllMocks(); });

const request = 'Send the requested message';
function runAction(message = request) {
  return run(scope.instanceId, message, scope.siteId, scope.userId, [], false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { userMessageLogId: scope.userMessageLogId });
}

// Real effect observation, checkpoint step, validation and CAS; only the
// external tool/model and the DB transport are simulated. Install faults after
// the effect returns so they cannot accidentally exercise preflight instead.
function toolTurn(content: string, afterEffect?: () => void) {
  const execute = jest.fn(async () => ({ receipt_id: 'receipt-1', content }));
  const call = { id: 'write-1', type: 'function', function: { name: 'write_file', arguments: '{}' } };
  core.mockImplementationOnce(async (context, messages) => {
    const result = await recovery.runAssistantRecoveryTool(context.recoveryScope, 'write_file', {}, execute);
    afterEffect?.();
    return { messages: [...messages, { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) }], text: '', isDone: false };
  });
  return execute;
}

function expectNoFurtherWork(completedTurns = 1) {
  expect(core).toHaveBeenCalledTimes(completedTurns);
  expect(durableTurn).toHaveBeenCalledTimes(completedTurns);
  expect(complete).not.toHaveBeenCalled();
  expect(markFailed).not.toHaveBeenCalled();
  expect(pause).not.toHaveBeenCalled(); // Never fall back to a separate unfenced status write.
  expect(spawn).not.toHaveBeenCalled();
}

describe('recovery failure across the durable assistant boundary', () => {
  it.each([false, true])('retries a rejected provider admission through minute five (recovers: %s)', async recovers => {
    const start = Date.now();
    const execute = toolTurn('Already published');
    const times: number[] = [];
    core.mockImplementation(async (_context, messages, admitted) => {
      times.push(Date.now() - start);
      expect(db.action().details.status).toBe('running');
      expect(messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('Already published') });
      if (times.length > 1) expect(admitted).toEqual({ stepId: 'step-2', attempt: times.length - 1 });
      if (recovers && times.length === 9) return { messages, text: 'Recovered', isDone: true };
      throw new APIError(503, undefined, 'Temporary outage', undefined);
    });
    const result = await runAction();
    expect(times).toEqual([0, 5000, 15000, 30000, 60000, 120000, 180000, 240000, 300000]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(db.snapshot().settledRecovery).toBeUndefined();
    if (recovers) {
      expect(result.assistant_response).toBe('Recovered');
      expect(interruptedPause).not.toHaveBeenCalled();
      expect(db.snapshot().stepRetry).toBeUndefined();
    } else {
      expect(result).toMatchObject({ execution_status: 'paused', reason: 'provider_unavailable' });
      expect(interruptedPause).toHaveBeenCalledTimes(1);
    }
  });

  it('skips missed slots, preserves the original window on early redelivery, and honors a longer provider wait', async () => {
    const start = Date.now();
    const times: number[] = [];
    core.mockImplementation(async () => {
      times.push(Date.now() - start);
      if (times.length === 2) loseRetryEvent = true;
      throw new APIError(429, undefined, 'Busy', { 'retry-after': times.length === 1 ? '90' : times.length === 3 ? '360' : '1' });
    });
    await expect(runAction()).resolves.toMatchObject({ reason: 'provider_unavailable' });
    expect(times).toEqual([0, 90000, 120000, 480000]);
    expect(db.snapshot().stepRetry).toMatchObject({ stepId: 'step-1', provider: { startedAt: start, attempt: 3 } });
  });

  it('stops a later provider retry when cancellation arrives during the wait', async () => {
    core.mockImplementation(async () => {
      if (core.mock.calls.length === 3) loseRetryEvent = true;
      throw new APIError(502, undefined, 'Busy', undefined);
    });
    onWake = () => { db.action().details.status = 'cancelled'; };
    await runAction();
    expect(db.action().details.status).toBe('cancelled');
    expect(core).toHaveBeenCalledTimes(3);
    expect(interruptedPause).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('durably pauses invalid initial user content before the first model or tool call', async () => {
    const execute = toolTurn('should not be written');
    const initial = 'Inspect this image: data:image/png;base64,iVBORw0KGgo=';
    await expect(runAction(initial)).resolves.toMatchObject({ success: false, execution_status: 'paused', code: 'ASSISTANT_CHECKPOINT_REJECTED' });
    expect(db.action().details).toMatchObject({ status: 'paused', recovery_pause_reason: 'checkpoint_rejected',
      assistant_recovery: { messages: [], inFlight: false } });
    expect(JSON.stringify(db.writes())).not.toContain(initial);
    await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'inactive' });
    expect(execute).not.toHaveBeenCalled();
    expectNoFurtherWork(0);
  });

  it('stops before any effect when storage cannot confirm entry to a valid turn', async () => {
    const execute = toolTurn('should not be written');
    db.beforeQuery = query => {
      db.error = query.update?.details.assistant_recovery.inFlight ? { message: 'entry store unavailable' } : undefined;
    };
    await expect(runAction()).rejects.toThrow(/checkpoint could not be confirmed/i);
    expect(db.action().details).toMatchObject({ status: 'running', assistant_recovery: { messages: [], inFlight: false } });
    expect(execute).not.toHaveBeenCalled();
    expectNoFurtherWork(0);
  });

  it('saves the exact structured receipt after a transient write failure and continues without repeating the effect', async () => {
    const content = 'const row={data:result.rows,metadata:{count:12}};';
    let attempts = 0;
    const execute = toolTurn(content, () => {
      db.beforeQuery = query => {
        const snapshot = query.update?.details.assistant_recovery;
        const checkpoint = snapshot && !snapshot.inFlight && snapshot.messages.at(-1)?.role === 'tool';
        db.error = checkpoint && ++attempts === 1 ? { message: 'transient write error' } : undefined;
      };
    });
    core.mockImplementationOnce(async (_context, messages) => {
      expect(messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'write-1',
        content: JSON.stringify({ receipt_id: 'receipt-1', content }) });
      expect(db.snapshot().messages).toEqual(messages);
      const answer = 'Saved 12 rows.';
      return { messages: [...messages, { role: 'assistant', content: answer }], text: answer, isDone: true };
    });
    await expect(runAction()).resolves.toMatchObject({ assistant_response: 'Saved 12 rows.' });
    expect(attempts).toBe(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(core).toHaveBeenCalledTimes(2);
    expect(db.action().details.status).toBe('completed');
    expect(db.snapshot().inFlight).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['inline image', (): string => '<img src="data:image/png;base64,iVBORw0KGgo=">'],
    ['oversized text', (): string => 'a'.repeat(MAX_RECOVERY_MESSAGES_BYTES)],
  ] as const)('persists a nonclaimable pause instead of retrying an effect with %s output', async (_label, makeContent) => {
    const execute = toolTurn(makeContent());
    await expect(runAction()).resolves.toMatchObject({ success: false, execution_status: 'paused', code: 'ASSISTANT_CHECKPOINT_REJECTED' });
    expect(db.action().details).toMatchObject({ status: 'paused', recovery_pause_reason: 'checkpoint_rejected' });
    // Keep the prior transcript and evidence; never fabricate a replayable result.
    expect(db.snapshot()).toMatchObject({ inFlight: true, messages: [{ role: 'user', content: request }],
      toolObservations: [{ name: 'write_file', outcome: 'returned' }] });
    await expect(recovery.claimAssistantRecovery(scope, { allowStaleInFlight: true })).rejects.toMatchObject({ code: 'inactive' });
    expect(execute).toHaveBeenCalledTimes(1);
    expectNoFurtherWork();
  });

  it('never overwrites cancellation between validation and the pause write', async () => {
    const execute = toolTurn('data:image/png;base64,AA==', () => {
      db.beforeUpdate = () => { db.action().details.status = 'cancelled'; };
    });
    await expect(runAction()).resolves.toMatchObject({ success: false, execution_status: 'superseded' });
    expect(db.action().details.status).toBe('cancelled');
    expect(db.action().details.recovery_pause_reason).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expectNoFurtherWork();
  });

  it('raises an operational error when the pause cannot be persisted without rerunning the tool or claiming a pause', async () => {
    const execute = toolTurn('data:image/png;base64,AA==', () => {
      db.beforeQuery = query => {
        db.error = query.update?.details.status === 'paused' ? { message: 'pause store unavailable' } : undefined;
      };
    });
    await expect(runAction()).rejects.toThrow(/checkpoint could not be confirmed/i);
    expect(db.action().details.status).toBe('running');
    expect(db.snapshot()).toMatchObject({ inFlight: true, toolObservations: [{ name: 'write_file', outcome: 'returned' }] });
    expect(execute).toHaveBeenCalledTimes(1);
    expectNoFurtherWork();
  });

  it('pauses the owned action when private context cannot be verified instead of leaving it eligible for cron', async () => {
    core.mockRejectedValueOnce(new RecoveryError('private_context_unavailable'));
    const result = await run(scope.instanceId, 'Check availability', scope.siteId, scope.userId, [], false,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, { userMessageLogId: scope.userMessageLogId });
    expect(result).toMatchObject({success:false, execution_status:'paused', code:'ASSISTANT_PRIVATE_CONTEXT_UNAVAILABLE'});
    expect(interruptedPause).toHaveBeenCalledWith(expect.objectContaining(scope), 'context_unavailable');
    await expect(recovery.claimAssistantRecovery(scope, {allowStaleInFlight:true})).rejects.toMatchObject({code:'inactive'});
    expect(spawn).not.toHaveBeenCalled();
  });
  it.each(['lost acknowledgement', 'first write lost', 'persistent outage'])('legacy non-interactive step settles only the release write on %s', async fault => {
    const messages = [{ role: 'user', content: request }];
    await recovery.initializeAssistantRecovery(scope, execution);
    await recovery.markAssistantRecoveryInFlight(scope, messages);
    const original = db.snapshot();
    core.mockRejectedValueOnce(new TransientBindingPreflightError());
    let writes = 0;
    db.beforeQuery = query => {
      db.error = undefined;
      if (!query.update?.details.assistant_recovery.retryNotBefore) return;
      writes++;
      if (fault === 'lost acknowledgement') db.afterUpdate = () => { throw new Error('response lost'); };
      else if (fault === 'persistent outage' || writes === 1) db.error = { message: 'unavailable' };
    };
    const result = await legacyTurn({ recoveryScope: scope }, messages);
    if (fault === 'persistent outage') {
      expect(result).toEqual({ recoveryUnavailable: true, recoveryCode: 'storage_unavailable', isDone: false, text: '' });
      expect(db.snapshot()).toEqual(original);
    } else {
      expect(result).toMatchObject({ recoverableFailure: true, retryNotBefore: Date.now() + 1000 });
      expect(db.snapshot()).toMatchObject({ inFlight: false, respawnCount: 0, messages });
      await expect(recovery.claimAssistantRecovery(scope)).rejects.toMatchObject({ code: 'in_flight' });
    }
    expect(writes).toBe(fault === 'lost acknowledgement' ? 1 : 2);
    if (writes === 2) expect(db.writes().at(-1)).toEqual(db.writes().at(-2));
    expect(core).toHaveBeenCalledTimes(1);
    expect(legacyTurn).toHaveBeenCalledTimes(1);
    expect(durableTurn).not.toHaveBeenCalled();
  });

  it('does not report terminal failure or start a continuation after an applied but unreadable native permit', async () => {
    core.mockImplementationOnce(async () => {
      db.afterUpdate = () => { db.error = { message: 'readback unavailable' }; };
      throw new TransientBindingPreflightError();
    });
    await expect(runAction()).resolves.toMatchObject({ success: false, execution_status: 'unconfirmed' });
    expect(db.action().details.status).toBe('running');
    expect(db.snapshot()).toMatchObject({ inFlight: true, respawnCount: 0, stepRetry:{state:'permitted'} });
    expectNoFurtherWork();
  });

  it('releases a transient preflight once, without serializing the transcript', async () => {
    const messages = [{role: 'user', content: 'Original question'}];
    await recovery.initializeAssistantRecovery(scope, execution);
    await recovery.markAssistantRecoveryInFlight(scope, messages);
    core.mockRejectedValueOnce(new TransientBindingPreflightError());
    const result = await legacyTurn({ recoveryScope: scope }, messages);
    expect(result).toEqual({ recoverableFailure: true, retryNotBefore: Date.now() + 1000, isDone: false, text: '' });
    expect(db.snapshot()).toMatchObject({ inFlight: false, messages });
    jest.spyOn(Date, 'now').mockReturnValue(result.retryNotBefore);
    const claim = await recovery.claimAssistantRecovery({ ...scope, generation: 0 });
    await recovery.loadAssistantRecovery(scope, claim.resumeToken);
    const owner = { ...scope, generation: claim.snapshot.respawnCount };
    await recovery.markAssistantRecoveryInFlight(owner, messages);
    core.mockRejectedValueOnce(new TransientBindingPreflightError());
    await expect(legacyTurn({ recoveryScope: owner }, messages)).rejects.toThrow();
    expect(db.snapshot()).toMatchObject({ inFlight: true, respawnCount: 1 });
  });

  it.each([false, true])('keeps the original permit across early SDK redelivery (cancelled during wait: %s)', async cancelled => {
    loseRetryEvent = true;
    const deadline = Date.now() + 1000;
    core.mockRejectedValueOnce(new TransientBindingPreflightError()).mockImplementationOnce(async (_ctx, messages, admitted) => {
      expect(Date.now()).toBe(deadline);
      expect(admitted).toEqual({ stepId:'step-1' }); // New delivery, original billing/step identity.
      return { isDone:true, text:'Recovered on retry', messages };
    });
    const wake = jest.fn(() => {
      expect(core).toHaveBeenCalledTimes(1);
      expect(db.snapshot().stepRetry).toEqual({stepId:'step-1',state:'permitted'});
      if (cancelled) db.action().details.status = 'cancelled';
    });
    onWake = wake;
    const result = await runAction();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(durableTurn).toHaveBeenCalledTimes(2);
    expect(core).toHaveBeenCalledTimes(cancelled ? 1 : 2);
    expect(db.snapshot().settledRecovery).toBeUndefined(); // Does not spend policy 2.
    expect(db.action().details.status).toBe(cancelled ? 'cancelled' : 'completed');
    if (!cancelled) expect(result.assistant_response).toBe('Recovered on retry');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('performs one native step retry then one same-run recovery, retaining the completed tool output', async () => {
    const execute = toolTurn('Published article 123');
    core.mockRejectedValueOnce(new TransientBindingPreflightError()).mockRejectedValueOnce(new TransientBindingPreflightError());
    core.mockImplementationOnce(async (context, messages) => {
      expect(context.settledRecovery).toBe('context');
      expect(context.systemPrompt).toContain('Continue the original user request');
      expect(messages.at(-1)).toMatchObject({ role:'tool', tool_call_id:'write-1', content:expect.stringContaining('Published article 123') });
      return { isDone:true, text:'Published article 123.', messages };
    });
    const result = await runAction();
    expect(result.assistant_response).toBe('Published article 123.');
    expect(core).toHaveBeenCalledTimes(4); // tool step, initial admission, native retry, context recovery
    expect(durableTurn).toHaveBeenCalledTimes(3);
    expect(db.snapshot()).toMatchObject({respawnCount:0, settledRecovery:'context'});
    expect(db.action().details.status).toBe('completed');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
  });

  it('uses policy 2, not another native permit, when a deferred retry is also rejected', async () => {
    loseRetryEvent = true;
    core.mockRejectedValueOnce(new TransientBindingPreflightError()).mockRejectedValueOnce(new TransientBindingPreflightError())
      .mockImplementationOnce(async (context, messages, admitted) => {
        expect(admitted).toBeUndefined();
        expect(context.settledRecovery).toBe('context');
        return { isDone:true, text:'Recovered with context', messages };
      });
    const result = await runAction();
    expect(result.assistant_response).toBe('Recovered with context');
    expect(core).toHaveBeenCalledTimes(3);
    const permitted = db.writes().filter(write => write.update?.details?.assistant_recovery?.stepRetry?.state === 'permitted');
    expect(permitted).toHaveLength(1);
    expect(db.snapshot().settledRecovery).toBe('context');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('can report an uncertain send from its own evidence without a new request or repeating it', async () => {
    let effects = 0;
    const messages = [{ role: 'user', content: 'Send the requested message' }];
    core.mockImplementationOnce(async (context) => recovery.runAssistantRecoveryTool(
      context.recoveryScope, 'send', { recipient_id: 'recipient-1' }, async () => {
        effects++;
        db.error = { message: 'Temporary persistence outage after provider accepted' };
        return { accepted: true };
      },
    ));
    core.mockImplementationOnce(async (context, input) => {
      expect(context.settledRecovery).toBe('evidence_only');
      expect(context.systemPrompt).toContain('unknown');
      expect(context.systemPrompt).toContain('send');
      expect(input).toEqual(messages); // No invented successful tool receipt.
      return { isDone: true, text: 'The message was submitted; delivery is unconfirmed.', messages: input };
    });
    pause.mockImplementationOnce(async () => { db.action().details.status = 'paused'; });
    const resumed = await runAction();
    expect(resumed).toMatchObject({success:false, execution_status:'paused', code:'ASSISTANT_EVIDENCE_DELIVERED', assistant_response:expect.stringContaining('unconfirmed')});
    expect(complete).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(db.action().details.status).toBe('paused');
    expect(effects).toBe(1);
    expect(durableTurn).toHaveBeenCalledTimes(2);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('demonstrates why throwing the original recovery error cannot preserve its identity', () => {
    const original = new RecoveryError('conflict');
    const durable = new FatalError(original.message);
    expect(durable.name).not.toBe(original.name);
    expect(durable).not.toBeInstanceOf(RecoveryError);
  });
});