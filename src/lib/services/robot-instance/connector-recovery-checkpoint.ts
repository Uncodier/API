import { connectorObservation, observedToolName } from '@/lib/connectors/connector-observation';
import { historicalToolReference } from '@/lib/connectors/historical-tool-reference';
import { isRecord, type AssistantRecoverySnapshot } from './assistant-recovery-schema';
import { ownerConnectorTranscript } from './owner-connector-transcript';
import { hasUnknownToolEffect } from './assistant-recovery-tool-effect';

const OWNER_NOTICE = 'The owner-only connector context was not saved here. Do not replay completed connector calls or infer their contents.';
const PRIVATE_BATCH_NOTICE = 'Private tool context omitted. Do not replay the batch or infer its outcome. Reconcile in the original system.';

/** Project only a detached, validated checkpoint copy. The live model still receives
 * its exact references/receipts. Report private call/unknown-effect evidence, not
 * mere catalog capability or a discovery-only observation. Safe to re-project. */
export function protectConnectorCheckpoint(checkpoint: Pick<AssistantRecoverySnapshot, 'messages'>, privateAsk: boolean): boolean {
  const owner = privateAsk ? ownerConnectorTranscript(checkpoint.messages) : undefined;
  let restricted = !!owner;
  if (owner) {
    checkpoint.messages = [...checkpoint.messages.slice(0, owner.start), {
      role: 'assistant', content: OWNER_NOTICE,
    }];
  }
  // The host rebuilds its system prompt on every resume. Do not duplicate its
  // pinned-account instruction or decorated schema on a user-visible log row.
  if (privateAsk) checkpoint.messages = checkpoint.messages.filter(m => !isRecord(m) || m.role !== 'system');
  const { messages } = checkpoint;
  const results = new Map<string, Record<string, unknown>>();
  for (const message of messages) {
    if (isRecord(message) && message.role === 'assistant' && (message.content === OWNER_NOTICE || message.content === PRIVATE_BATCH_NOTICE)) restricted = true;
    if (isRecord(message) && message.role === 'tool' && typeof message.tool_call_id === 'string') {
      results.set(message.tool_call_id, message);
    }
  }
  for (const message of messages) {
    if (!isRecord(message) || message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (!isRecord(call) || !isRecord(call.function) || typeof call.function.name !== 'string') continue;
      const result = typeof call.id === 'string' ? results.get(call.id) : undefined;
      const observation = connectorObservation(call.function.name, call.function.arguments, result?.content);
      if (!observation) {
        const reference = historicalToolReference(call.function.name, call.function.arguments, result?.content);
        if (reference && result) {
          // Redacting stale guidance must not clear an uncertain-effect fence.
          const unknown = hasUnknownToolEffect(result.content, call.function.name, call.function.arguments);
          if (unknown) restricted = true;
          call.function.arguments = JSON.stringify(reference.args);
          result.content = JSON.stringify({ historical: true, message: reference.message,
            ...(unknown && { code:'TOOL_OUTCOME_UNKNOWN' }) });
        }
        continue;
      }
      if (observation.action === 'call' || observation.action === 'connector') restricted = true;
      // A call can include parallel calls, prose and reasoning; later messages
      // can quote the receipt. Never restore those as ordinary shared history.
      // An unparseable/oversized routed call may also have been an HR call.
      if (observation.tool_origin === 'hr' || (observation.action === 'connector' && !observation.tool_origin)) {
        checkpoint.messages = [...messages.slice(0, messages.indexOf(message)), {
          role: 'assistant', content: PRIVATE_BATCH_NOTICE,
        }];
        return true;
      }
      call.function.name = observedToolName(call.function.name);
      call.function.arguments = JSON.stringify(observation);
      if (result) {
        if (typeof result.name === 'string') result.name = observedToolName(result.name);
        result.content = 'Private tool details omitted from recovery. This is not an execution receipt. Do not replay this call.';
      }
    }
  }
  return restricted;
}
