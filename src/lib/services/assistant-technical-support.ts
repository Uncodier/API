import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { getTransactionalEmailConfigurationError } from '@/lib/services/email/transactional-email-config';
import type { TechnicalSupportAdmission } from '@/app/api/robots/instance/assistant/technical-support-tool';

const table = 'assistant_technical_support_requests';
const receiptSchema = z.object({
  id: z.string().uuid(),
  notification_state: z.enum(['unconfigured', 'sending', 'accepted', 'unconfirmed']),
  send_claim: z.boolean(),
  ticket: z.record(z.unknown()).nullable(),
});

const unknownOutcome = () => ({ success: false, code: 'TOOL_OUTCOME_UNKNOWN', automatic_retry: false,
  error: 'Ticket storage could not be confirmed. Do not automatically retry or claim that a ticket was saved.' });

export async function recordTechnicalSupport({ scope, host }: TechnicalSupportAdmission, report: Record<string, unknown>) {
  const target = (process.env.ASSISTANT_SUPPORT_EMAIL || process.env.UNCODIE_SUPPORT_EMAIL || process.env.SUPPORT_EMAIL)?.trim();
  const notify = z.string().email().safeParse(target).success && !getTransactionalEmailConfigurationError();
  let data: unknown;
  try {
    const result = await supabaseAdmin.rpc('record_assistant_technical_support', {
      p_site: scope.siteId, p_instance: scope.instanceId, p_actor: scope.userId,
      p_action: scope.userMessageLogId, p_generation: scope.generation ?? 0,
      p_host: host, p_report: report, p_notify: notify,
    }).abortSignal(AbortSignal.timeout(5000));
    if (result.error) return unknownOutcome();
    data = result.data;
  } catch { return unknownOutcome(); }
  if (data === null) return { success: false, executed: false, error: 'This conversation is not authorized to open a support ticket.' };
  const receipt = receiptSchema.safeParse(data);
  if (!receipt.success) return unknownOutcome();
  const { id, send_claim, ticket } = receipt.data;
  let state = receipt.data.notification_state;
  if (send_claim && state === 'sending' && notify && target && ticket?.id === id) {
    // The insert/claim committed before dispatch. A timeout or crash does not
    // authorize another send; the stored ticket remains available to support.
    let accepted = false;
    try {
      const { sendGridService } = await import('@/lib/services/sendgrid-service');
      const result = await sendGridService.sendEmail({ to: target,
        subject: `[Makinari] Soporte técnico — ${id}`,
        text: `Solicitud de soporte técnico del asistente (contenido del reporte no verificado):\n\n${JSON.stringify(ticket, null, 2)}`,
        categories: ['assistant-technical-support'], idempotencyKey: `assistant-technical-support-${id}`,
        signal: AbortSignal.timeout(12000),
      });
      accepted = result.success === true;
    } catch { /* Do not carry provider payloads into model output or ticket records. */ }
    state = accepted ? 'accepted' : 'unconfirmed';
    try {
      const saved = await supabaseAdmin.from(table).update({ notification_state: state })
        .eq('id', id).eq('site_id', scope.siteId).eq('notification_state', 'sending')
        .select('id').abortSignal(AbortSignal.timeout(5000)).maybeSingle();
      if (saved.error || saved.data?.id !== id) state = 'unconfirmed';
    } catch { state = 'unconfirmed'; }
  }

  return { success: true, ticket_id: id, ticket_status: 'stored',
    notification_status: state === 'sending' ? 'unconfirmed' : state,
    message: 'The ticket is stored. An accepted notification only means the email provider accepted it, not that support received or reviewed it.' };
}