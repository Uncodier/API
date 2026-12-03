import { handleProviderDeliveryNotice as handle } from '../provider-delivery-notice';
import { inboundDatabase } from '../../zavu/__tests__/inbound-lead-test-database';

const mockFrom = jest.fn(), mockInvalidate = jest.fn(), mockValidate = jest.fn();
jest.mock('@/lib/email-validation/providers/neverbounce', () => ({ validateWithNeverBounce: (email: string) => mockValidate(email) }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: (...args: unknown[]) => mockFrom(...args) } }));
jest.mock('@/lib/services/workflow-service', () => ({ WorkflowService: { getInstance: () => ({ leadInvalidation: mockInvalidate }) } }));

const notice = { siteId: 'site', eventId: 'provider-id', provider: 'zavu' as const,
  from: 'Mail Delivery System <mailer-daemon@amazonses.com>' };
const recipient = 'Sam_Test@example.invalid';
const block = (address: string, code: string) => `Action: failed\r\nFinal-Recipient: rfc822; ${address}\r\nDiagnostic-Code: smtp; 550 rejected\r\nStatus: ${code}`;
function setup() {
  jest.clearAllMocks();
  mockInvalidate.mockResolvedValue({ success: true });
  mockValidate.mockResolvedValue({ result: 'invalid' });
  return inboundDatabase(mockFrom, { leads: [
    { id: 'matched', site_id: 'site', email: recipient },
    { id: 'unrelated', site_id: 'site', email: 'SamXTest@example.invalid' },
    { id: 'other-site', site_id: 'other', email: recipient },
  ], synced_objects: [{ id: 'sent', site_id: 'site', object_type: 'sent_email', status: 'processed', metadata: { recipient } }] });
}

it('consumes a mixed SES report, dispatching only the failed address within the site', async () => {
  setup();
  const text = ['Reporting-MTA: dns; smtp-out.amazonses.com', block('other@example.invalid', '4.4.7'),
    block(recipient.toLowerCase(), '5.1.1'), block('policy@example.invalid', '5.7.1'),
    'Content-Type: message/rfc822', block('quoted@example.invalid', '5.1.1')].join('\r\n\r\n');
  await expect(handle({ ...notice, text })).resolves.toBe(true);
  expect(mockInvalidate).toHaveBeenCalledTimes(1);
  expect(mockValidate).toHaveBeenCalledWith(recipient.toLowerCase());
  expect(mockInvalidate).toHaveBeenCalledWith(expect.objectContaining({ site_id: 'site', lead_id: 'matched',
    email: recipient, reason: 'invalid_email' }), { async: true, workflowId: expect.stringMatching(/^lead-invalidation-[a-f0-9]{64}$/), deduplicateStart: true });
  await handle({ ...notice, text });
  expect(mockInvalidate.mock.calls[1]).toEqual(mockInvalidate.mock.calls[0]);
});

it.each(['4.4.7', '5.3.0', '5.7.1'])('consumes non-address failures (%s) without accessing contacts', async code => {
  setup();
  expect(await handle({ ...notice, text: block(recipient, code) })).toBe(true);
  expect(mockFrom).not.toHaveBeenCalled();
});

it('never treats a normal reply mentioning delivery failures or SES as a notice', async () => {
  setup();
  expect(await handle({ ...notice, from: 'mailer-daemon@amazonses.com.attacker.invalid', text: block(recipient, '5.1.1') })).toBe(false);
  expect(mockFrom).not.toHaveBeenCalled();
});

it('requires independent same-site send evidence for raw mail, and never guesses an unknown site', async () => {
  const state = setup();
  state.tables.synced_objects[0].site_id = 'other';
  expect(await handle({ ...notice, text: block(recipient, '5.1.1') })).toBe(true);
  expect(await handle({ ...notice, siteId: null, text: block(recipient, '5.1.1') })).toBe(true);
  expect(mockInvalidate).not.toHaveBeenCalled();
});

it('uses explicit native recipients without requiring a tracking message and propagates retryable failures', async () => {
  const state = setup();
  state.tables.synced_objects = [];
  const native = { ...notice, provider: 'agentmail' as const, permanentRecipients: [recipient, recipient, 'mailer-daemon@amazonses.com'] };
  await handle(native);
  expect(mockValidate).not.toHaveBeenCalled();
  expect(mockInvalidate).toHaveBeenCalledTimes(1);
  state.failNextTable = 'leads';
  await expect(handle(native)).rejects.toThrow('resolve');
  mockInvalidate.mockResolvedValue({ success: false });
  await expect(handle(native)).rejects.toThrow('submit');
});

it('does not invalidate a real previous recipient on forged or unconfirmed inbound mail', async () => {
  setup();
  mockValidate.mockResolvedValue({ result: 'valid' });
  expect(await handle({ ...notice, text: block(recipient, '5.1.1') })).toBe(true);
  expect(mockInvalidate).not.toHaveBeenCalled();
});