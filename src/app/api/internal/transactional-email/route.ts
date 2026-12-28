import { z } from 'zod';
import { after } from 'next/server';
import { extractApiKeyCredential, isWebMailCredential } from '@/lib/security/api-key-credential';
import { BodyTooLargeError, readBoundedText } from '@/lib/security/request-body';
import { getTransactionalEmailProvider } from '@/lib/services/email/transactional-email-config';
import { sendGridService } from '@/lib/services/sendgrid-service';
import { admitMail, dispatchMail, mailReady } from '@/lib/services/email/web-mail-queue';

export const maxDuration = 60;

// Signing messages carry a single short-lived capability, never an attachment,
// a caller-provided template or arbitrary HTML. Keep them out of queue history.
const signing = z.object({
  kind: z.literal('contract'), operationId: z.string().uuid(), to: z.string().email().max(254),
  purpose: z.enum(['invite','verify','completed','reminder','payment','renewal']),
  value: z.string().max(96),
}).strict();

async function sendSigningNotice(input: z.infer<typeof signing>) {
  const { purpose, operationId, value, to } = input;
  const subjects = { invite: 'Agreement ready for review', verify: 'Your signing verification code',
    completed: 'Signed agreement available', reminder: 'Reminder: review your agreement',
    payment: 'Agreement payment available', renewal: 'Agreement renewal notice' };
  if (purpose === 'verify' ? !/^\d{8}$/.test(value) : !/^[a-zA-Z0-9_-]{32,64}$/.test(value)) return failure(400);
  try {
    const app = new URL(process.env.CONTRACTS_APP_ORIGIN || '');
    if (app.protocol !== 'https:' || app.username || app.password || app.origin !== process.env.CONTRACTS_APP_ORIGIN) return failure(503);
    if (getTransactionalEmailProvider() !== 'zavu') return failure(503);
    const subject = subjects[purpose];
    const text = purpose === 'verify' ? `Your verification code is ${value}. It expires in 10 minutes. Do not share it.`
      : `${subject}. Open your private link: ${app.origin}/sign#${value}\nDo not forward this link. Opening it does not sign an agreement or make a payment.`;
    const result = await sendGridService.sendEmail({to:[to],subject,text,html:`<p>${text.replace('\n','<br>')}</p>`,
      categories:['contract'], idempotencyKey:`web:contract:${operationId}`,signal:AbortSignal.timeout(20000)});
    return result.success ? Response.json({success:true,operationId},{status:202}) : failure(502);
  } catch { return failure(502); }
}

const mail = z.object({
  kind: z.enum(['orders', 'sales', 'bills', 'quotations', 'booking']),
  operationId: z.string().uuid(),
  context: z.object({ siteId: z.string().uuid(), documentId: z.string().uuid(), actorId: z.string().uuid().nullable() }).strict().optional(),
  to: z.array(z.string().trim().max(254).email()).min(1).max(22),
  subject: z.string().trim().min(1).max(998).regex(/^[^\r\n]+$/),
  html: z.string().min(1).max(128_000),
  text: z.string().max(64_000).optional(),
  attachments: z.tuple([z.object({
    filename: z.string().max(128).regex(/^[\w.-]+$/),
    type: z.enum(['application/pdf', 'text/calendar']),
    content: z.string().min(8).max(4_000_000),
    disposition: z.literal('attachment'),
  }).strict()]),
}).strict().refine(({ kind, to, attachments: [file], context }) => {
  if (context && (kind === 'booking') !== (context.actorId === null)) return false;
  const bytes = Buffer.from(file.content, 'base64');
  if (bytes.toString('base64') !== file.content) return false;
  if (kind === 'booking') {
    return file.type === 'text/calendar' && file.filename === 'invite.ics' && bytes.length <= 64_000
      && bytes.toString().startsWith('BEGIN:VCALENDAR\r\n') && bytes.toString().trimEnd().endsWith('END:VCALENDAR');
  }
  return to.length === 1 && file.type === 'application/pdf' && file.filename.endsWith('.pdf')
    && bytes.subarray(0, 5).toString() === '%PDF-';
});

function failure(status: number) {
  return Response.json({ success: false }, { status });
}

// No email, credential details or test recipient needed to verify the deployed boundary.
export async function GET(request: Request) {
  if (!await isWebMailCredential(extractApiKeyCredential(request))) return failure(403);
  if (new URL(request.url).search) return failure(400);
  if (!await mailReady()) return failure(503);
  return Response.json({ ready: true }, { headers: { 'Cache-Control': 'private, no-store' } });
}

// Only the trusted web server renders templates and resolves authorized document recipients.
export async function POST(request: Request) {
  if (!await isWebMailCredential(extractApiKeyCredential(request))) return failure(403);
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return failure(415);
  let raw: unknown;
  try {
    raw = JSON.parse(await readBoundedText(request, 4_300_000));
  } catch (error) {
    return failure(error instanceof BodyTooLargeError ? 413 : 400);
  }
  const notice = signing.safeParse(raw);
  if (notice.success) return sendSigningNotice(notice.data);
  const parsed = mail.safeParse(raw);
  if (!parsed.success) return failure(400);
  const { kind, operationId, context, ...message } = parsed.data;
  if (context) {
    try {
      const admission = await admitMail({ ...message, kind, operationId, context });
      if (admission === 'invalid') return failure(400);
      if (admission === 'conflict' || admission === 'busy') return failure(409);
      if (admission === 'created') after(() => dispatchMail(operationId));
      return Response.json({ success: true, queued: true, operationId }, { status: 202 });
    } catch {
      // The insert response could have been lost. Never dispatch a second copy.
      console.error('Web email admission unavailable', { kind, operationId });
      return failure(502);
    }
  }
  // Compatibility for pre-outbox web releases. They expect synchronous provider acceptance.
  try {
    // Only Zavu isolates each recipient and supports per-operation idempotency.
    if (getTransactionalEmailProvider() !== 'zavu') return failure(503);
    const result = await sendGridService.sendEmail({
      ...message, categories: [kind], idempotencyKey: `web:${kind}:${operationId}`,
      signal: AbortSignal.timeout(25_000),
    });
    if (!result.success) return failure(502);
    return Response.json({ success: true }, { status: 202 });
  } catch {
    return failure(502);
  }
}
