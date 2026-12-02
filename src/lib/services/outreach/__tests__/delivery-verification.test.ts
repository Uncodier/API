jest.mock('@/lib/services/zavu/client', () => ({ zavuFetch: jest.fn() }));
jest.mock('@/lib/integrations/agentmail/agentmail-service', () => ({ listInboxMessages: jest.fn() }));

import { zavuFetch } from '@/lib/services/zavu/client';
import { listInboxMessages } from '@/lib/integrations/agentmail/agentmail-service';
import { verifyProviderDelivery } from '@/lib/messaging/provider-delivery-verifiers';

const zavu = jest.mocked(zavuFetch);
const agentMail = jest.mocked(listInboxMessages);
const lookup = { provider: 'zavu', sender: 'exact-sender', channel: 'email', recipient: 'lead@example.test',
  startedAt: '2026-11-30T22:01:15.000Z', reference: 'makinari-outreach-attempt' };
const row = { id: 'zavu-id', senderId: lookup.sender, direction: 'outbound', channel: 'email', to: lookup.recipient,
  createdAt: '2026-11-30T22:01:16.000Z', status: 'delivered', metadata: { makinari_outreach_ref: lookup.reference } };

beforeEach(() => jest.resetAllMocks());

test('Zavu follows pagination and verifies only the exact outgoing attempt', async () => {
  zavu.mockResolvedValueOnce({ items: [{ ...row, direction: 'inbound' }, { ...row, senderId: 'other' }], nextCursor: '+1' })
    .mockResolvedValueOnce({ items: [row] });
  await expect(verifyProviderDelivery(lookup)).resolves.toEqual({ state: 'sent', messageId: row.id, sentAt: row.createdAt });
  expect(zavu.mock.calls[1][0]).toContain('cursor=%2B1');
  expect(zavu.mock.calls[0][0]).toContain('to=lead%40example.test&channel=email');
  expect(zavu.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' });
  expect(agentMail).not.toHaveBeenCalled();
});

test.each(['queued', 'failed', 'sending'])('a Zavu record in %s is not proof of success', async status => {
  zavu.mockResolvedValue({ items: [{ ...row, status }] });
  await expect(verifyProviderDelivery(lookup)).resolves.toEqual({ state: 'uncertain', reason: status === 'failed' ? 'unconfirmed' : 'pending' });
});

test('missing attempt reference does not query provider history or guess from nearby messages', async () => {
  await expect(verifyProviderDelivery({ ...lookup, reference: undefined })).resolves.toEqual({ state: 'uncertain', reason: 'invalid_identity' });
  expect(zavu).not.toHaveBeenCalled();
});

test('multiple candidates, incomplete history and provider errors do not confirm a send', async () => {
  zavu.mockResolvedValueOnce({ items: [row, { ...row, id: 'other' }] });
  await expect(verifyProviderDelivery(lookup)).resolves.toEqual({ state: 'uncertain', reason: 'unconfirmed' });
  zavu.mockResolvedValue({ items: [row], nextCursor: 'repeated' });
  await expect(verifyProviderDelivery(lookup)).resolves.toEqual({ state: 'uncertain', reason: 'incomplete' });
  zavu.mockRejectedValue(new Error('timeout'));
  await expect(verifyProviderDelivery(lookup)).resolves.toEqual({ state: 'uncertain', reason: 'lookup_failed' });
});

test('AgentMail looks up the exact source inbox, recipient and outbound label', async () => {
  const sender = 'agent@example.test';
  const message = { inbox_id: sender, from: `Agent <${sender}>`, to: [`Lead <${lookup.recipient}>`],
    message_id: 'agentmail-id', labels: [lookup.reference, 'sent'], timestamp: row.createdAt };
  agentMail.mockResolvedValue({ messages: [{ ...message, from: 'another@example.test' }, message] });
  await expect(verifyProviderDelivery({ ...lookup, provider: 'agent_email', sender })).resolves.toEqual({
    state: 'sent', messageId: message.message_id, sentAt: message.timestamp,
  });
  agentMail.mockResolvedValue({ messages: [{ ...message, labels: [lookup.reference] }] });
  await expect(verifyProviderDelivery({ ...lookup, provider: 'agent_email', sender })).resolves.toEqual({ state: 'uncertain', reason: 'unconfirmed' });
  expect(agentMail.mock.calls[0][0]).toBe(sender);
  expect(agentMail.mock.calls[0][1].get('labels')).toBe(lookup.reference);
  expect(zavu).not.toHaveBeenCalled();
});

test('SMTP has no implied fallback to another provider', async () => {
  await expect(verifyProviderDelivery({ ...lookup, provider: 'email' })).resolves.toEqual({ state: 'uncertain', reason: 'unsupported' });
  expect(zavu).not.toHaveBeenCalled();
  expect(agentMail).not.toHaveBeenCalled();
});