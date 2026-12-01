import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assertAutomationSendAllowed, type AutomationSendIdentity } from '@/lib/services/channels/automation-send-guard';
import { sendMessage } from '@/lib/integrations/agentmail/agentmail-service';
import { EmailTrackingService } from '@/lib/services/tracking/EmailTrackingService';
import { SyncedObjectsService } from '@/lib/services/synced-objects/SyncedObjectsService';
import { EmailSendService } from './EmailSendService';
import { validateEmailAttachments, type EmailAttachment } from './email-attachments';

export interface AgentMailSendParams {
  attachments?: EmailAttachment[];
  automationIdentity?: AutomationSendIdentity;
  email: string;
  subject: string;
  message: string;
  html?: string;
  signatureHtml?: string;
  agent_id?: string;
  conversation_id?: string;
  lead_id?: string;
  site_id: string;
  username: string;
  domain: string;
  senderEmail: string;
  /** Central delivery owns the message metadata/lease; only inject tracking. */
  preserveMessageMetadata?: boolean;
  deliveryReference?: string;
  trackingId?: string; // 🆕 Permite reutilizar un ID de tracking existente
}

export class AgentMailSendService {
  static async sendViaAgentMail(params: AgentMailSendParams) {
    const attachments = validateEmailAttachments(params.attachments);
    const {
      email,
      subject,
      message,
      html,
      signatureHtml,
      agent_id,
      conversation_id,
      lead_id,
      site_id,
      username,
      domain,
      senderEmail,
      trackingId: providedTrackingId
    } = params;

    const inboxId = `${username}@${domain}`;
    const targetEmail = email;

    // Prepare HTML content with signature
    const messageWithMarkdown = EmailSendService.applyInlineMarkdown(message, true);
    const isHtmlInput = /<(html|body|table)\b/i.test(messageWithMarkdown);
    let htmlContent = html || (isHtmlInput ? messageWithMarkdown : EmailSendService.renderMessageWithLists(messageWithMarkdown, true));
    if (signatureHtml) {
      htmlContent = `
        <div style="font-family: sans-serif; line-height: 1.5;">
          <div>${htmlContent}</div>
          <div style="margin-top: 20px;">${signatureHtml}</div>
        </div>
      `;
    } else {
      htmlContent = `<div style="font-family: sans-serif; line-height: 1.5;">${htmlContent}</div>`;
    }

    // Crear registro de mensaje para tracking o usar el proporcionado
    let trackingId = providedTrackingId;
    try {
      if (trackingId) {
        // Si ya tenemos trackingId, actualizamos el registro con los datos de AgentMail
        if (!params.preserveMessageMetadata) await supabaseAdmin
          .from('messages')
          .update({
            custom_data: {
              subject,
              recipient: targetEmail,
              sender: senderEmail,
              source: 'agentmail_tool'
            }
          })
          .eq('id', trackingId);
          
        htmlContent = EmailTrackingService.injectTracking(htmlContent, trackingId);
      } else if (conversation_id?.trim()) {
        // Tracking messages are children of conversations. Standalone email is
        // supported, but must not manufacture an orphan messages row. It still
        // has the provider receipt and synced_objects record below (like SMTP).
        const { data: newMessage, error: msgError } = await supabaseAdmin
          .from('messages')
          .insert([{
            conversation_id,
            lead_id,
            agent_id,
            content: message,
            role: 'assistant',
            custom_data: {
              subject,
              recipient: targetEmail,
              sender: senderEmail,
              source: 'agentmail_tool'
            }
          }])
          .select('id')
          .single();

        if (!msgError && newMessage) {
          trackingId = newMessage.id;
          htmlContent = EmailTrackingService.injectTracking(htmlContent, newMessage.id);
        }
      }
    } catch (err) {
      console.warn(`[AGENTMAIL_SEND] ⚠️ Error with tracking message:`, err);
    }

    // Send via AgentMail
    const agentmailParams = {
      to: targetEmail,
      subject,
      text: message.replace(/<[^>]+>/g, ''), // Plain text version without HTML tags
      html: htmlContent,
      ...(params.deliveryReference ? { labels: [params.deliveryReference] } : {}),
      ...(attachments?.length ? { attachments } : {}),
    };

    await assertAutomationSendAllowed(params.automationIdentity || params);
    const agentmailResponse = await sendMessage(inboxId, agentmailParams);

    // Update message tracking with AgentMail details
    if (trackingId && !params.preserveMessageMetadata) {
      try {
        await supabaseAdmin
          .from('messages')
          .update({
            custom_data: {
              ...(trackingId ? await supabaseAdmin.from('messages').select('custom_data').eq('id', trackingId).single().then(r => r.data?.custom_data) : {}),
              agentmail_message_id: agentmailResponse.message_id,
              agentmail_thread_id: agentmailResponse.thread_id,
              agentmail_inbox_id: inboxId,
              delivery: {
                status: 'sent',
                channel: 'agentmail',
                details: {
                  channel: 'agentmail',
                  recipient: targetEmail,
                  subject: subject,
                  timestamp: new Date().toISOString(),
                  api_messageId: agentmailResponse.message_id,
                },
                success: true,
                timestamp: new Date().toISOString(),
              },
              // Ensure recipient field is present for fallback searches
              recipient: targetEmail,
              subject: subject,
            }
          })
          .eq('id', trackingId);
          
        console.log(`[AGENTMAIL_SEND] ✅ Updated message ${trackingId} with AgentMail ID: ${agentmailResponse.message_id}`);
      } catch (updateError) {
        console.warn(`[AGENTMAIL_SEND] ⚠️ Error updating message with AgentMail ID:`, updateError);
      }
    }

    // Save to synced_objects
    if (agentmailResponse.message_id) {
      try {
        await SyncedObjectsService.createObject({
          external_id: agentmailResponse.message_id,
          site_id,
          object_type: 'sent_email',
          status: 'processed',
          provider: 'agentmail',
          metadata: {
            recipient: targetEmail,
            sender: senderEmail,
            subject,
            message_preview: message.substring(0, 200),
            sent_at: new Date().toISOString(),
            agent_id,
            conversation_id,
            lead_id,
            agentmail_message_id: agentmailResponse.message_id,
            agentmail_thread_id: agentmailResponse.thread_id,
            agentmail_inbox_id: inboxId,
            source: 'api_send_agentmail',
            processed_at: new Date().toISOString()
          }
        });
      } catch (syncError) {
        console.warn(`[AGENTMAIL_SEND] ⚠️ Error saving to synced_objects:`, syncError);
      }
    }

    return {
      success: true,
      status: 'sent',
      email_id: agentmailResponse.message_id,
      external_message_id: agentmailResponse.message_id,
      recipient: targetEmail,
      sender: senderEmail,
      subject,
      message_preview: message.substring(0, 200) + (message.length > 200 ? '...' : ''),
      sent_at: new Date().toISOString(),
      thread_id: agentmailResponse.thread_id
    };
  }
}
