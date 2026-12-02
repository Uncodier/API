import { createHash } from 'node:crypto';

/** Bind a receipt-only terminal result to the observed clues, not a guessed attempt. */
export function outreachReceiptFingerprint(d: Record<string, any>): string | undefined {
  const clues = [d.sent_at, d.provider_message_id, d.provider_call_id, d.external_message_id,
    d.delivery?.details?.message_id, d.delivery?.details?.api_messageId, d.agentmail_message_id];
  if (!clues.some(v => typeof v === 'string' && v.trim()) && d.delivery?.success !== true) return undefined;
  return createHash('sha256').update(JSON.stringify([...clues, d.delivery?.success === true])).digest('hex');
}
