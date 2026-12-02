import { supabaseAdmin } from '@/lib/database/supabase-client';
import { BusinessWorkflowService } from '../workflow/business-workflow-service';
import { getZavuTemplate } from './templates';

const field = 'whatsapp_text_delivery';
const providerId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id);

/** Only called after signature verification and durable webhook admission. */
export async function wakeApprovedRoutedTemplate(event: any, verifiedSiteId?: string): Promise<void> {
  const { templateId, previousStatus, currentStatus } = event.data ?? {};
  const sender = event.senderId || event.data?.senderId || event.sender?.id;
  if (currentStatus !== 'approved' || previousStatus === 'approved' || !providerId(templateId) || !providerId(sender)) return;

  const { data: settings, error: siteError } = await supabaseAdmin.from('settings').select('site_id')
    .contains('channels', { connections: [{ zavu_sender_id: sender }] }).limit(2);
  if (siteError) throw new Error('Zavu template approval sender lookup unavailable');
  if (settings?.length !== 1 || (verifiedSiteId && settings[0].site_id !== verifiedSiteId)) return;

  // Zavu delivers WABA approvals to one sender, possibly in another site.
  // Resolve the unique provider template using only an internal receipt.
  const { data: rows, error } = await supabaseAdmin.from('messages').select('id, custom_data, conversations!inner(site_id)')
    .eq(`custom_data->${field}->template->>id`, templateId)
    .eq(`custom_data->${field}->route->>provider`, 'zavu')
    .in(`custom_data->${field}->>state`, ['pending', 'attempting']).limit(2);
  if (error) throw new Error('Zavu template approval receipt lookup unavailable');
  if (rows?.length !== 1) return;
  const row = rows[0];
  const receipt = row.custom_data?.[field];
  const owner = receipt?.workflow_owner;
  if (!owner || row.custom_data?.provider_message_id || receipt.provider_message_id
    || typeof owner.workflow_id !== 'string' || !owner.workflow_id || !providerId(owner.run_id)
    || !providerId(receipt.route?.connectionId)) return;
  // An authenticated sender is not authority over another site's templates.
  // Across sites the webhook is only a hint: require project-authenticated
  // approval of the exact route-bound template before signaling anything.
  const conversation = Array.isArray(row.conversations) ? row.conversations[0] : row.conversations;
  const siteId = (conversation as { site_id?: string } | null)?.site_id;
  if (!siteId) return;
  if (siteId !== settings[0].site_id) {
    const ref = receipt.template;
    if (typeof ref?.name !== 'string' || typeof ref?.language !== 'string') return;
    const current = await getZavuTemplate(templateId);
    if (current.id !== templateId || current.name !== ref.name || current.language !== ref.language
      || current.status !== 'approved' || current.whatsapp?.status?.toLowerCase() !== 'approved') return;
  }
  await BusinessWorkflowService.getInstance().wakeRoutedZavuTemplate(owner,
    { message_id: row.id, template_id: templateId, connection_id: receipt.route.connectionId });
}