import { z } from 'zod';
import { extractApiKeyCredential, isServiceApiKeyCredential } from '@/lib/security/api-key-credential';
import { BodyTooLargeError, readBoundedText } from '@/lib/security/request-body';
import { getTransactionalEmailProvider } from '@/lib/services/email/transactional-email-config';
import { sendGridService } from '@/lib/services/sendgrid-service';

const mail = z.object({
  kind: z.enum(['orders', 'sales', 'bills', 'quotations', 'booking']),
  operationId: z.string().uuid(),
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
}).strict().refine(({ kind, to, attachments: [file] }) => {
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

// Only the trusted web server renders templates and resolves authorized document recipients.
export async function POST(request: Request) {
  if (!await isServiceApiKeyCredential(extractApiKeyCredential(request))) return failure(403);
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return failure(415);
  let raw: unknown;
  try {
    raw = JSON.parse(await readBoundedText(request, 4_300_000));
  } catch (error) {
    return failure(error instanceof BodyTooLargeError ? 413 : 400);
  }
  const parsed = mail.safeParse(raw);
  if (!parsed.success) return failure(400);
  const { kind, operationId, ...message } = parsed.data;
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
