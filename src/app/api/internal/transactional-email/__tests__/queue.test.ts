import { randomUUID, randomBytes } from 'node:crypto';
import { after } from 'next/server';
import { GET, POST } from '../route';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { sendGridService } from '@/lib/services/sendgrid-service';
import { reconcileWebMail, recipientHash } from '@/lib/services/email/web-mail-receipts';
import { matchesReceipt } from '@/lib/services/email/web-mail-sweep';

jest.mock('next/server', () => ({ after: jest.fn() }));
jest.mock('@/lib/services/sendgrid-service', () => ({ sendGridService: { sendEmail: jest.fn() } }));
jest.mock('@/lib/status/telemetry', () => ({ recordTelemetry: jest.fn() }));
jest.mock('@/lib/security/upstash-rest', () => ({ claimKey: async () => ({ state: 'contended' }) }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { rpc: jest.fn(), from: jest.fn() } }));

const original = process.env;
const key = randomUUID(), sender = randomUUID(), operationId = randomUUID(), recipient = 'client@example.test';
const context = { siteId: randomUUID(), actorId: randomUUID(), documentId: randomUUID() };
const payload = { kind: 'orders', to: [recipient], operationId, context, subject: 'private subject', html: '<p>private</p>',
  attachments: [{ content: Buffer.from('%PDF-1.7').toString('base64'), type: 'application/pdf', disposition: 'attachment', filename: 'order.pdf' }] };
const rpc = supabaseAdmin.rpc as jest.Mock;
const send = jest.mocked(sendGridService.sendEmail);
const url = 'https://api.example.test/api/internal/transactional-email';
const post = (credential: string = key) => POST(new Request(url, { method: 'POST', body: JSON.stringify(payload),
  headers: { 'x-api-key': credential, 'content-type': 'application/json' } }));
const run = () => (jest.mocked(after).mock.calls[0][0] as () => Promise<void>)();
const response = (data: unknown, error = null) => ({ abortSignal: async () => ({ data, error }) });
beforeEach(() => {
  jest.resetAllMocks();
  process.env = { NODE_ENV: 'test', TRANSACTIONAL_EMAIL_PROVIDER: 'zavu', TRANSACTIONAL_EMAIL_SERVICE_KEY: key,
    SERVICE_API_KEY: randomUUID(), TRANSACTIONAL_EMAIL_ZAVU_SENDER_ID: sender, TRANSACTIONAL_EMAIL_FROM_EMAIL: 'sender@example.test',
    ZAVUDEV_API_KEY: randomUUID(), TRANSACTIONAL_EMAIL_ZAVU_SITE_ID: randomUUID(),
    TRANSACTIONAL_EMAIL_ZAVU_CONNECTION_ID: randomUUID(), ENCRYPTION_KEY: randomBytes(32).toString('hex') };
  let envelope: string | null, fingerprint: string;
  rpc.mockImplementation((name, args) => {
    if (name === 'enqueue_web_email') {
      envelope = args.p_envelope; fingerprint = args.p_fingerprint;
      return response('created');
    }
    if (name === 'take_web_email') {
      const job = envelope ? { envelope, sender, fingerprint, site: context.siteId, actor: context.actorId,
        document: context.documentId, kind: payload.kind, created: new Date().toISOString() } : null;
      envelope = null;
      return response(job);
    }
    return response(true);
  });
});
afterEach(() => { process.env = original; });

it('checks dedicated auth, sender and storage without dispatching', async () => {
  (supabaseAdmin.from as jest.Mock).mockReturnValue({ select: () => ({ limit: async () => ({ error: null }) }) });
  expect((await GET(new Request(url))).status).toBe(403);
  expect((await post(process.env.SERVICE_API_KEY)).status).toBe(403);
  expect((await GET(new Request(url, { headers: { 'x-api-key': key } }))).status).toBe(200);
  expect(after).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
it('persists a sealed envelope before acknowledging and dispatches only the claimed operation', async () => {
  const receipt = await post();
  expect(receipt.status).toBe(202);
  expect(await receipt.json()).toEqual({ success: true, queued: true, operationId });
  expect(send).not.toHaveBeenCalled();
  expect(JSON.stringify(rpc.mock.calls)).not.toContain(recipient);
  expect(JSON.stringify(rpc.mock.calls)).not.toContain(payload.subject);
  send.mockResolvedValue({ success: true, recipientResults: [{ to: recipient, success: true, messageId: 'msg_1', status: 'queued' }] });
  await run(); await run();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: [recipient], customArgs: { web_mail_id: operationId },
    idempotencyKey: `web:orders:${operationId}` }));
  expect(rpc).toHaveBeenCalledWith('record_web_email', expect.objectContaining({ p_provider: 'msg_1', p_state: 'queued' }));
});
it.each(['busy','conflict','duplicate'])('never schedules another dispatch for %s', async value => {
  rpc.mockReturnValueOnce(response(value));
  expect((await post()).status).toBe(value === 'duplicate' ? 202 : 409);
  expect(after).not.toHaveBeenCalled();
});
it('keeps timeouts uncertain without a fabricated receipt', async () => {
  await post();
  send.mockResolvedValue({ success: false, diagnostic: { stage: 'dispatch', code: 'deadline_exceeded' } });
  await run();
  expect(rpc).toHaveBeenCalledWith('record_web_email', expect.objectContaining({ p_provider: null, p_state: 'pending' }));
  expect(send).toHaveBeenCalledTimes(1);
});
it('binds webhook and passive reads to sender, outbound channel, operation, recipient and provider', async () => {
  const message = { id: 'msg_1', channel: 'email', direction: 'outbound', senderId: sender, to: recipient,
    status: 'delivered', metadata: { web_mail_id: operationId } };
  const event = { type: 'message.delivered', data: { ...message, messageId: message.id } };
  expect(await reconcileWebMail(event, randomUUID(), randomUUID())).toBe(false);
  expect(await reconcileWebMail({ ...event, senderId: randomUUID() })).toBe(false);
  expect(await reconcileWebMail({ ...event, type: 'message.failed' })).toBe(false);
  expect(rpc).not.toHaveBeenCalled();
  expect(await reconcileWebMail(event)).toBe(true);
  const row = { op: operationId, sender, recipient: recipientHash(recipient), provider: null, check_number: 1 };
  expect(matchesReceipt(row, message)).toBe(true);
  expect(matchesReceipt(row, { ...message, metadata: undefined })).toBe(false);
  expect(matchesReceipt(row, { ...message, direction: 'inbound' })).toBe(false);
  expect(matchesReceipt({ ...row, provider: 'other' }, message)).toBe(false);
  expect(matchesReceipt({ ...row, provider: message.id }, { ...message, metadata: undefined })).toBe(true);
});