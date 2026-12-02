import { zavuFetch } from '@/lib/services/zavu/client';
import { listInboxMessages } from '@/lib/integrations/agentmail/agentmail-service';
import { createDeliveryVerifier, type DeliveryVerifier } from './delivery-verification';

const MAX_PAGES = 5;
const LOOKUP_TIMEOUT_MS = 5000;
const CLOCK_SKEW_MS = 60_000;
const address = (value: string) => (value.match(/<([^<>]+)>\s*$/)?.[1] || value).trim().toLowerCase();

interface HistoryRow { id: string; at: string; reference?: string; confirmed: boolean; pending?: boolean }

function scanHistory(load: (lookup: Parameters<DeliveryVerifier>[0], cursor: string | undefined, signal: AbortSignal) =>
Promise<{ rows: HistoryRow[]; next?: string | null }>): DeliveryVerifier {
  return async lookup => {
    const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    const earliest = Date.parse(lookup.startedAt) - CLOCK_SKEW_MS;
    const matches = new Map<string, HistoryRow>();
    let unidentified = false;
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const { rows, next } = await load(lookup, cursor, signal);
      for (const row of rows) {
        const at = Date.parse(row.at);
        if (lookup.reference && row.reference === lookup.reference) {
          if (typeof row.id !== 'string' || !row.id.trim() || !Number.isFinite(at) || at < earliest) return { state: 'uncertain', reason: 'unconfirmed' };
          const previous = matches.get(row.id);
          matches.set(row.id, { ...row, confirmed: row.confirmed && (!previous || previous.confirmed), pending: row.pending && (!previous || previous.pending) });
        } else if ((!lookup.reference || !row.reference) && (!Number.isFinite(at) || at >= earliest)) {
          unidentified = true;
        }
      }
      if (next === undefined || next === null) {
        const [match] = matches.values();
        if (matches.size === 1 && match.confirmed) return { state: 'sent', messageId: match.id, sentAt: new Date(match.at).toISOString() };
        if (matches.size === 1 && match.pending) return { state: 'uncertain', reason: 'pending' };
        if (matches.size || unidentified) return { state: 'uncertain', reason: 'unconfirmed' };
        return { state: 'not_found' };
      }
      if (typeof next !== 'string' || !next || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    return { state: 'uncertain', reason: 'incomplete' };
  };
}

interface ZavuMessage {
  id: string; createdAt: string; senderId?: string; channel: string; direction: string;
  to: string; status: string; metadata?: Record<string, string>;
}

const verifyZavu = scanHistory(async (lookup, cursor, signal) => {
  const query = new URLSearchParams({ to: lookup.recipient, channel: lookup.channel, limit: '100' });
  if (cursor) query.set('cursor', cursor);
  const { items, nextCursor } = await zavuFetch<{ items: ZavuMessage[]; nextCursor?: string | null }>(
    `/messages?${query}`, { method: 'GET', signal, redirect: 'error' });
  if (!Array.isArray(items)) throw new Error('Invalid Zavu message list');
  return { next: nextCursor, rows: items.filter(row => row.direction === 'outbound' && row.channel === lookup.channel
    && (!row.senderId || row.senderId === lookup.sender) && (lookup.channel === 'email'
      ? address(row.to) === address(lookup.recipient) : row.to === lookup.recipient)).map(row => ({
    id: row.id, at: row.createdAt, reference: row.metadata?.makinari_outreach_ref,
    pending: row.senderId === lookup.sender && ['queued', 'sending'].includes(row.status),
    confirmed: row.senderId === lookup.sender && ['sent', 'delivered', 'read'].includes(row.status),
  })) };
});

const verifyAgentMail = scanHistory(async (lookup, cursor, signal) => {
  const query = new URLSearchParams({ limit: '100', after: new Date(Date.parse(lookup.startedAt) - CLOCK_SKEW_MS).toISOString() });
  if (lookup.reference) query.append('labels', lookup.reference);
  if (cursor) query.set('page_token', cursor);
  const { messages, next_page_token } = await listInboxMessages(lookup.sender, query, signal);
  return { next: next_page_token, rows: messages.filter(row => row.inbox_id === lookup.sender
    && address(row.from) === address(lookup.sender) && row.to.length === 1 && address(row.to[0]) === address(lookup.recipient)).map(row => ({
    id: row.message_id, at: row.timestamp,
    reference: row.labels.find(label => label === lookup.reference),
    // Require positive send evidence, not merely the absence of a failure label.
    confirmed: row.labels.includes('sent') && !row.labels.some(label => ['draft', 'bounced', 'rejected', 'failed'].includes(label)),
  })) };
});

export const verifyProviderDelivery = createDeliveryVerifier(new Map([
  ['zavu', lookup => lookup.channel === 'voice' ? Promise.resolve({ state: 'uncertain', reason: 'unsupported' }) : verifyZavu(lookup)],
  ['agent_email', lookup => lookup.channel !== 'email' ? Promise.resolve({ state: 'uncertain', reason: 'unsupported' }) : verifyAgentMail(lookup)],
]));