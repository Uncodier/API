import { randomUUID } from 'node:crypto';
import { POST } from '../route';
import { sendGridService } from '@/lib/services/sendgrid-service';

jest.mock('@/lib/services/sendgrid-service', () => ({ sendGridService: { sendEmail: jest.fn() } }));
const send = jest.mocked(sendGridService.sendEmail);
const original = process.env;
const key = randomUUID();
const file = { filename: 'order-1.pdf', content: Buffer.from('%PDF-1.7').toString('base64'),
  type: 'application/pdf', disposition: 'attachment' };
const mail = { kind: 'orders', operationId: randomUUID(), to: ['client@example.test'],
  subject: 'Order', html: '<p>Order</p>', attachments: [file] };
function post(fields = {}, credential = key) {
  return POST(new Request('https://api.example.test/api/internal/transactional-email', {
    method: 'POST', headers: { 'x-api-key': credential, 'content-type': 'application/json' },
    body: JSON.stringify({ ...mail, ...fields }),
  }));
}
beforeEach(() => {
  process.env = { ...original, TRANSACTIONAL_EMAIL_PROVIDER: 'zavu', SERVICE_API_KEY: key };
  send.mockReset().mockResolvedValue({ success: true });
});
afterEach(() => { process.env = original; });

it('delivers only pinned private links or bounded codes without document attachments', async () => {
  const sendNotice = (purpose: string, value: string) => POST(new Request('https://api.example.test/api/internal/transactional-email', {
    method:'POST', headers:{'x-api-key':key,'content-type':'application/json'},
    body:JSON.stringify({kind:'contract',purpose,value,to:'recipient@example.test',operationId:randomUUID()}),
  }));
  process.env.CONTRACTS_APP_ORIGIN = 'https://workspace.example.test';
  const token = randomUUID();
  expect((await sendNotice('invite','https://other.example.test')).status).toBe(400);
  expect((await sendNotice('verify',token)).status).toBe(400);
  expect((await sendNotice('invite',token)).status).toBe(202);
  expect(send.mock.calls[0][0].text).toContain(`/sign#${token}`);
  expect(send.mock.calls[0][0].attachments).toBeUndefined();
  expect((await sendNotice('verify','12345678')).status).toBe(202);
});

it('rejects non-service requests and fails closed without Zavu', async () => {
  expect((await post({}, randomUUID())).status).toBe(403);
  delete process.env.TRANSACTIONAL_EMAIL_PROVIDER;
  expect((await post()).status).toBe(503);
  expect(send).not.toHaveBeenCalled();
});
it.each([{ kind: 'other' }, { from: 'other@example.test' }, { to: ['invalid'] },
  { to: [...mail.to, 'other@example.test'] }, { attachments: [{ ...file, content: 'YXJyYXk=' }] },
  { kind: 'booking' }, { subject: 'a\nb' }])('rejects invalid inputs %j', async fields => {
  expect((await post(fields)).status).toBe(400);
  expect(send).not.toHaveBeenCalled();
});
it.each(['orders', 'sales', 'bills', 'quotations'])('passes %s to the shared service', async kind => {
  expect((await post({ kind })).status).toBe(202);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ attachments: [file], to: mail.to,
    idempotencyKey: `web:${kind}:${mail.operationId}` }));
});
it('reports partial booking failure without leaking errors or retrying', async () => {
  send.mockResolvedValueOnce({ success: false, error: 'private' });
  const response = await post({ kind: 'booking', to: [...mail.to, 'guest@example.test'], attachments: [{
    ...file, type: 'text/calendar', filename: 'invite.ics',
    content: Buffer.from('BEGIN:VCALENDAR\r\nEND:VCALENDAR').toString('base64'),
  }] });
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ success: false });
  expect(send).toHaveBeenCalledTimes(1);
});
