import { createHash } from 'node:crypto';

/**
 * Call only after provider authentication. Provider IDs are opaque strings (email
 * IDs may include RFC Message-ID punctuation); never coerce objects or use text.
 * This key identifies both the service-owned preparation/dispatch receipt and
 * the registered action. The key alone is never authority to restart a workflow.
 * Historical random-ID admissions are not covered by this new reservation key.
 */
export function gearProviderActionId(channel: 'whatsapp' | 'email', eventId: unknown): string {
  if (typeof eventId !== 'string' || !eventId.trim() || /[\r\n\0]/.test(eventId)) {
    throw new Error('A valid authenticated Gear provider message ID is required');
  }
  const bytes = createHash('sha256')
    .update(JSON.stringify(['gear-provider-action-v1', channel, eventId]))
    .digest().subarray(0, 16);
  // RFC 9562 UUIDv8: application-defined deterministic identity, no new dependency.
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}