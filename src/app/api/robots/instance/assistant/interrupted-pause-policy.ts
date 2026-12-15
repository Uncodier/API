// Safe for both the workflow compiler and the HTTP stream. Never use provider
// error text, tool arguments or receipts as the public explanation of a pause.
const messages = {
  recovery_exhausted: 'This turn paused after the assistant reached its recovery limit. Completion of the request was not confirmed.',
  execution_interrupted: 'This turn paused after an interruption. The assistant could not confirm whether the last operation finished.',
  provider_unavailable: 'This turn paused because the model provider could not process the request. The assistant did not finish the turn.',
  context_unavailable: 'This turn paused because the assistant could not verify access to the private sources it needed.',
} as const;

export type InterruptedPauseReason = keyof typeof messages;

export function isInterruptedPauseReason(value: unknown): value is InterruptedPauseReason {
  return typeof value === 'string' && Object.hasOwn(messages, value);
}

export function interruptedPauseMessage(reason: InterruptedPauseReason): string {
  return messages[reason];
}