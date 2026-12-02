export interface DeliveryLookup {
  provider: string;
  sender: string;
  channel: string;
  recipient: string;
  startedAt: string;
  reference?: string;
}

export type DeliveryVerification =
  | { state: 'sent'; messageId: string; sentAt: string }
  | { state: 'not_found' }
  | { state: 'uncertain'; reason: 'unsupported' | 'invalid_identity' | 'lookup_failed' | 'incomplete' | 'unconfirmed' | 'pending' | 'persistence_failed' };

export type DeliveryVerifier = (lookup: DeliveryLookup) => Promise<DeliveryVerification>;

/** A lookup is read-only. In particular, not_found does not authorize a resend. */
export function createDeliveryVerifier(adapters: ReadonlyMap<string, DeliveryVerifier>): DeliveryVerifier {
  return async lookup => {
    if (!lookup.reference || !lookup.sender || !lookup.channel || !lookup.recipient || !Number.isFinite(Date.parse(lookup.startedAt))) {
      return { state: 'uncertain', reason: 'invalid_identity' };
    }
    const adapter = adapters.get(lookup.provider);
    if (!adapter) return { state: 'uncertain', reason: 'unsupported' };
    try { return await adapter(lookup); }
    catch { return { state: 'uncertain', reason: 'lookup_failed' }; }
  };
}

export const outreachDeliveryReference = (attemptId: string) => `makinari-outreach-${attemptId}`;