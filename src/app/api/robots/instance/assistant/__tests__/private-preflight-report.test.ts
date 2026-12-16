import { randomUUID } from 'node:crypto';
import { RecoveryError } from '@/lib/services/robot-instance/assistant-recovery-schema';
import { previousRecordFailure } from '@/lib/services/robot-instance/previous-record-failure';
import { instanceId, siteId, turn } from './assistant-turn-fixture';

jest.mock('@vercel/sandbox', () => ({ Sandbox: {} }));

function incident() {
  const f = turn(), secret = randomUUID(), scope = { siteId, instanceId, userId: randomUUID(), userMessageLogId: randomUUID() };
  const question = '¿Puedes crear y editar? ¿Cuál fue la bronca?';
  const items = Array.from({ length: 25 }, () => ({ title: secret }));
  const results = items.map((_, index) => ({ index, success: false, error: 'Failed to create record: Record category not found or access denied' }));
  const call = { id: randomUUID(), function: { name: 'tools', arguments: JSON.stringify({ action: 'call', name: 'record',
    args: JSON.stringify({ action: 'bulk_create', category_id: randomUUID(), items }) }) } };
  const receipt = { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ success: false, name: 'record', result: { success: false, results } }) };
  const logs = [{ id: randomUUID(), created_at: 'earlier', user_id: scope.userId, trusted_user_action: true, log_type: 'user_action', message: secret,
    details: { status: 'completed', assistant_recovery: { messages: [{ role: 'assistant', tool_calls: [call] }, receipt, { role: 'assistant', content: secret }] } } },
    { id: scope.userMessageLogId, created_at: 'later', user_id: scope.userId, trusted_user_action: true, log_type: 'user_action', message: question }];
  Object.assign(f.context, { instanceNodeId: undefined, callerSource: 'interactive', catalogUserSession: true, interactiveRecovery: true,
    executionMode: 'direct', initialPrivatePreflight: true, recoveryScope: scope, initialMessage: question, systemPrompt: secret, instance: { metadata: secret },
    previousRecordFailure: previousRecordFailure(logs, scope.userId) });
  f.ownerAnswers.loadOwnerConnectorFollowup.mockRejectedValue(new RecoveryError('private_context_unavailable'));
  return { ...f, secret, scope, logs, call, receipt, results };
}

it.each(['confirmed batch', 'different action', 'linked private data'])(
  'lets the agent handle an initial private-context error without granting data or tools: %s', async mode => {
    const f = incident();
    if (mode === 'different action') f.context.previousRecordFailure.forAction = randomUUID();
    if (mode === 'linked private data') { delete f.context.previousRecordFailure; f.context.initialMessage = `Resume /records/${randomUUID()}`; }
    const messages: any[] = [{ role: 'user', content: [{ type: 'text', text: f.secret }] }];
    const text = 'Respuesta del agente';
    f.executor.mockImplementationOnce(async (input, instance, opts) => {
      expect(input).toEqual([{ role: 'user', content: f.context.initialMessage }]);
      expect(instance).toEqual({});
      expect(opts).toMatchObject({ custom_tools: [], use_sdk_tools: false, enforceSingleTurn: true, checkpointMediaOnly: true });
      expect(opts.system_prompt.includes('25 items')).toBe(mode === 'confirmed batch');
      expect(opts.system_prompt.includes('category was supplied on the batch only')).toBe(mode === 'confirmed batch');
      expect(JSON.stringify([input, opts])).not.toContain(f.secret);
      return { isDone: true, text, messages, requestedPlanId: randomUUID(), output: { details: f.secret } };
    });
    const out = await f.run(f.context, messages);
    expect(out).toMatchObject({ isDone: true, text, resumable: false });
    expect(out).not.toHaveProperty('requestedPlanId');
    expect(JSON.stringify(out)).not.toContain(f.secret);
    expect(f.executor).toHaveBeenCalledTimes(1);
    expect(f.getTools).not.toHaveBeenCalled();
    expect(f.ownerAnswers.loadOwnerAskRecords).not.toHaveBeenCalled();
    expect(f.ownerAnswers.publishOwnerConnectorAnswer).not.toHaveBeenCalled();
  });

it.each(['tool receipt', 'later turn', 'settled recovery'])('pauses without replacing an existing checkpoint: %s', async mode => {
  const f = incident();
  const messages = [{ role: 'user', content: f.context.initialMessage }, ...(mode === 'tool receipt' ? [f.receipt] : [])];
  if (mode === 'later turn') delete f.context.initialPrivatePreflight;
  if (mode === 'settled recovery') f.context.settledRecovery = 'context';
  const before = structuredClone(messages);
  const out = await f.run(f.context, messages);
  expect(out).toEqual({ recoveryUnavailable: true, recoveryCode: 'private_context_unavailable', isDone: false, text: '' });
  expect(messages).toEqual(before);
  expect(f.executor).not.toHaveBeenCalled();
  expect(f.getTools).not.toHaveBeenCalled();
});

it.each(['other actor', 'untrusted current', 'partial success', 'mismatched receipt', 'malformed', 'unknown outcome'])(
  'does not diagnose the previous batch from %s', mode => {
    const f = incident();
    if (mode === 'other actor') f.logs[0].user_id = randomUUID();
    if (mode === 'untrusted current') f.logs[1].trusted_user_action = false;
    if (mode === 'partial success') f.results[0].success = true;
    if (mode === 'unknown outcome') f.results[0].error = 'Unconfirmed write';
    if (mode === 'mismatched receipt') f.receipt.tool_call_id = randomUUID();
    if (mode === 'malformed') f.call.function.arguments = 'not JSON';
    f.receipt.content = JSON.stringify({ success: false, name: 'record', result: { success: false, results: f.results } });
    expect(previousRecordFailure(f.logs, f.scope.userId)).toBeUndefined();
  });

it('does not convert ownership errors into permission to report', async () => {
  const f = incident(), cancelled = new RecoveryError('inactive');
  f.ownerAnswers.loadOwnerConnectorFollowup.mockRejectedValue(cancelled);
  await expect(f.run(f.context, [])).rejects.toBe(cancelled);
  expect(f.executor).not.toHaveBeenCalled();
});