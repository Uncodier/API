import { z } from 'zod';
import { authenticateSetupUser, SiteSetupError } from '@/lib/billing/channel-setup-access';
import { ResourceLicenseError } from '@/lib/billing/licensed-resources';
import { requireConnectorSiteAccess } from '@/lib/connectors/account-access';
import { ConnectorError } from '@/lib/connectors/types';
import { requireSiteAgentInbox } from '@/lib/integrations/agentmail/site-inbox';
import { BodyTooLargeError, readBoundedText } from '@/lib/security/request-body';

const address = z.string().email().max(254);
const recipients = z.union([address, z.array(address).min(1).max(20)]);
const content = z.string().min(1).max(100_000);
const input = z.object({
  site_id: z.string().uuid().transform(id => id.toLowerCase()), inbox_id: address.optional(),
  email: address.optional(), to: recipients.optional(), cc: recipients.optional(), bcc: recipients.optional(),
  subject: z.string().trim().min(1).max(256).regex(/^[^\r\n\0]+$/),
  text: content.optional(), message: content.optional(), html: content.optional(),
}).strict().refine(body => Boolean(body.email) !== Boolean(body.to) && (body.text || body.message || body.html));
const receipt = z.object({ message_id: z.string().min(1).max(512), thread_id: z.string().min(1).max(512) });
const headers = { 'Cache-Control': 'private, no-store' };
const failure = (status: number, message: string) => Response.json({ success: false, error: { message } }, { status, headers });
const asList = (value?: string | string[]) => typeof value === 'string' ? [value] : value;

/** Standalone manager send only. No sender/header overrides or conversation writes. */
export async function POST(request: Request) {
  try {
    const actor = await authenticateSetupUser(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return failure(415, 'JSON content type required.');
    }
    const body = input.parse(JSON.parse(await readBoundedText(request, 256 * 1024)));
    await requireConnectorSiteAccess(body.site_id, actor, true);
    const inbox = await requireSiteAgentInbox(body.site_id, body.inbox_id);
    const key = process.env.AGENTMAIL_API_KEY;
    if (!key) return failure(503, 'Channel unavailable.');
    try {
      const response = await fetch(`https://api.agentmail.to/v0/inboxes/${encodeURIComponent(inbox)}/messages/send`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ to: asList(body.to || body.email), cc: asList(body.cc), bcc: asList(body.bcc),
          text: body.text || body.message, html: body.html, subject: body.subject }),
      });
      if (!response.ok) throw new Error();
      const result = receipt.parse(await response.json());
      return Response.json({ success: true, status: 'sent', ...result }, { headers });
    } catch {
      // A lost receipt is not proof that the provider rejected the message.
      return failure(502, 'Delivery unconfirmed. Check the provider before retrying.');
    }
  } catch (error) {
    const status = error instanceof SiteSetupError || error instanceof ConnectorError || error instanceof ResourceLicenseError
      ? error.status : error instanceof BodyTooLargeError ? 413 : error instanceof SyntaxError || error instanceof z.ZodError ? 400 : 503;
    return failure(status, status === 401 ? 'Sign in to send.' : status === 403 ? 'Channel unavailable.'
      : status < 500 ? 'Invalid message request.' : 'Channel verification unavailable.');
  }
}
