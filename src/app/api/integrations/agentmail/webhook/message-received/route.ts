import { NextRequest, NextResponse } from 'next/server';
import { verifySvixWebhook } from '@/lib/integrations/agentmail/svix-verification';
import { supabaseAdmin } from '@/lib/database/supabase-server';
import { WorkflowService } from '@/lib/services/workflow-service';
import { projectedAgentInbox, requireSiteAgentInbox } from '@/lib/integrations/agentmail/site-inbox';
import { ResourceLicenseError } from '@/lib/billing/licensed-resources';
import { SiteSetupError } from '@/app/api/site/setup/setup-request';
import { readBoundedText, BodyTooLargeError } from '@/lib/security/request-body';
import { ConversationService } from '@/lib/services/conversation-service';
import { resolveAgentMailWebhookVerificationContext } from '@/lib/integrations/agentmail/site-webhook-secret';
import { handleProviderDeliveryNotice } from '@/lib/services/email/provider-delivery-notice';
import { recordTelemetry } from '@/lib/status/telemetry';

/**
 * POST handler for AgentMail message.received webhook event
 * Triggers customerSupport workflow for incoming messages
 */
export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  let processingAuthenticatedEvent = false;
  try {
    console.log('📩 [AgentMail] message.received webhook received');

    // Get raw body for signature verification
    const body = await readBoundedText(request, 1_000_000);

    // Verify the Svix signature before parsing or processing the payload.
    const verificationContext = await resolveAgentMailWebhookVerificationContext(
      body,
      process.env.AGENTMAIL_WEBHOOK_SECRET_MESSAGE_RECEIVED,
    );
    if (verificationContext.secret === null) {
      return NextResponse.json(
        { success: false, error: 'Webhook verification is unavailable' },
        { status: 503 },
      );
    }
    const payload = await verifySvixWebhook(body, verificationContext.secret);
    
    if (!payload) {
      return NextResponse.json(
        { success: false, error: 'Invalid webhook signature' },
        { status: 401 },
      );
    }

    // Validate payload structure
    if (!payload || payload.type !== 'event' || payload.event_type !== 'message.received') {
      return NextResponse.json(
        { success: false, error: 'Invalid payload structure' },
        { status: 400 }
      );
    }

    const message = payload.message;
    if (typeof message?.message_id !== 'string' || !message.message_id || message.message_id.length > 512) {
      return NextResponse.json(
        { success: false, error: 'Missing message.message_id in payload' },
        { status: 400 }
      );
    }
    processingAuthenticatedEvent = true;

    // Inspect the original notice, before chat text cleanup, deduplication or Gear routing.
    // Never use a domain guess or a site identifier supplied by the sender for suppression.
    const sender = Array.isArray(message.from) ? message.from[0] : message.from;
    const noticeFrom = typeof sender === 'object' && sender !== null
      ? sender.email || sender.address || sender.text : sender;
    if (await handleProviderDeliveryNotice({
      provider: 'agentmail',
      siteId: verificationContext.siteId,
      eventId: payload.event_id || message.message_id,
      from: typeof noticeFrom === 'string' ? noticeFrom : undefined,
      subject: typeof message.subject === 'string' ? message.subject : undefined,
      text: [message.text, message.extracted_text, message.body, message.content].find(
        value => typeof value === 'string' && value.length > 0,
      ),
    })) {
      await recordTelemetry('integrations_agentmail', 'up', 'Authenticated AgentMail delivery notice acknowledged', Date.now() - startedAt);
      return NextResponse.json({ success: true, message_id: message.message_id, event_type: 'message.received', handled_by: 'delivery_notice' });
    }

    // Extract email and name from message.from field
    // Format can be: "Name <email@example.com>" or just "email@example.com"
    let email: string | undefined;
    let name: string | undefined;

    if (typeof noticeFrom === 'string') {
      const fromMatch = noticeFrom.match(/^(.+?)\s*<(.+?)>$|^(.+?)$/);
      if (fromMatch) {
        if (fromMatch[2]) {
          // Format: "Name <email@example.com>"
          name = fromMatch[1].trim();
          email = fromMatch[2].trim();
        } else if (fromMatch[3]) {
          // Format: "email@example.com" or just the email
          const potentialEmail = fromMatch[3].trim();
          if (potentialEmail.includes('@')) {
            email = potentialEmail;
          } else {
            name = potentialEmail;
          }
        }
      }
    }

    // Check if message is intended for Gear System directly
    if (message.inbox_id && String(message.inbox_id).toLowerCase() === 'gear@makinari.email') {
      console.log(`⚙️ [AgentMail] Intercepted message for gear@makinari.email`);
      
      // We process the email just like a Gear WhatsApp message
      if (!email) {
        console.warn(`⚠️ [AgentMail] No sender email found for gear message, skipping`);
        return NextResponse.json(
          { success: true, message_id: message.message_id, event_type: 'message.received', skipped: 'no_sender' },
          { status: 200 }
        );
      }

      const { handleGearEmailWebhook } = await import('@/app/api/agents/gear/email/handler');
      
      // Pass the raw message payload, the extracted email and name
      await handleGearEmailWebhook(message, email, name);
      
      return NextResponse.json(
        { success: true, message_id: message.message_id, event_type: 'message.received', handled_by: 'gear' },
        { status: 200 }
      );
    }

    // No address/domain, sender-based site discovery or implicit paid channel.
    // No exact licensed path is carried by this legacy workflow contract.
    const siteId = verificationContext.siteId;
    if (!siteId || typeof message.inbox_id !== 'string') throw new ResourceLicenseError();
    await requireSiteAgentInbox(siteId, message.inbox_id);

    const existing = await supabaseAdmin.from('messages').select('id,conversations!inner(site_id)')
      .eq('conversations.site_id', siteId).eq('role', 'user')
      .eq('custom_data->>origin_message_id', message.message_id).limit(1);
    if (existing.error) throw new Error('Could not verify incoming message');
    if (existing.data?.length) {
      await recordTelemetry('integrations_agentmail', 'up', 'Authenticated AgentMail duplicate acknowledged', Date.now() - startedAt);
      return NextResponse.json({ success: true, skipped: 'duplicate' });
    }
    const { data: site, error: siteError } = await supabaseAdmin.from('sites').select('user_id').eq('id', siteId).single();
    if (siteError || !site?.user_id) throw new Error('Could not verify incoming message owner');
    const userId = site.user_id;

    // Extract message content from payload
    let messageContent = '';
    
    // Attempt to use EmailTextExtractorService to get clean text
    try {
      const { EmailTextExtractorService } = await import('@/lib/services/email/EmailTextExtractorService');
      const extraction = await EmailTextExtractorService.extractEmailTextAsync(message, {
        preserveStructure: false,
        removeHeaders: true,
        removeQuotedText: true,
        removeSignatures: true,
        removeLegalDisclaimer: true
      });
      messageContent = extraction.extractedText || extraction.plainText;
    } catch (error) {
      console.warn(`⚠️ [AgentMail] Error using EmailTextExtractorService:`, error);
      messageContent = message.body || message.text || message.content || message.html || '';
    }

    // Validate that we have at least the message content and one identifier
    if (!messageContent) {
      console.warn(`⚠️ [AgentMail] Message content is empty, skipping workflow`);
      return NextResponse.json(
        { success: true, message_id: message.message_id, event_type: 'message.received', skipped: 'no_content' },
        { status: 200 }
      );
    }

    // Find lead by email and existing email conversation
    let leadId: string | undefined;
    let conversationId: string | undefined;

    if (email && siteId) {
      try {
        // Find lead by email
        const { data: lead, error: leadError } = await supabaseAdmin
          .from('leads')
          .select('id')
          .eq('email', email.toLowerCase().trim())
          .eq('site_id', siteId)
          .limit(1)
          .single();

        if (!leadError && lead) {
          leadId = lead.id;
          console.log(`✅ [AgentMail] Found lead by email: ${leadId}`);

          // Find existing open email conversation for this lead
          const existingConversationId = await ConversationService.findExistingConversation(
            leadId,
            undefined, // visitorId
            siteId,
            'email' // origin/channel
          );

          if (existingConversationId) {
            conversationId = existingConversationId;
            console.log(`✅ [AgentMail] Found existing email conversation: ${conversationId}`);
          } else {
            console.log(`ℹ️ [AgentMail] No existing email conversation found for lead ${leadId}`);
          }
        } else {
          console.log('[AgentMail] No existing lead found');
        }
      } catch (error: any) {
        console.warn(`⚠️ [AgentMail] Error finding lead/conversation:`, error.message);
        // Continue without lead/conversation - workflow will create them if needed
      }
    }

    // Extraction and conversation lookups can be slow. Recheck the same inbox
    // at workflow admission, without accepting a changed default.
    await projectedAgentInbox(siteId, message.inbox_id);
    // Trigger customerSupportWorkflow asynchronously (non-blocking)
    (async () => {
      try {
        const workflowService = WorkflowService.getInstance();
        const workflowResult = await workflowService.customerSupportMessage(
          {
            conversationId: conversationId, // Use existing conversation if found
            userId: userId,
            message: messageContent,
            agentId: undefined, // Workflow will determine agent
            site_id: siteId,
            lead_id: leadId, // Use existing lead if found
            visitor_id: undefined,
            name: name,
            email: email,
            origin: 'email',
            origin_message_id: message.message_id,
          },
          {
            priority: 'high',
            async: false,
            retryAttempts: 3,
            taskQueue: 'high',
            workflowId: `customer-support-email-${siteId || 'nosid'}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
          }
        );

        let finalLeadId = leadId;
        let finalConversationId = conversationId;

        if (workflowResult.success) {
          console.log(`✅ [AgentMail] customerSupportWorkflow triggered successfully: ${workflowResult.workflowId}`);
          
          // If the workflow created a lead or conversation, it might be in the result data
          if (workflowResult.data?.lead_id) {
            finalLeadId = workflowResult.data.lead_id;
          }
          if (workflowResult.data?.conversation_id) {
            finalConversationId = workflowResult.data.conversation_id;
          }
        } else {
          console.error(`❌ [AgentMail] Error triggering customerSupportWorkflow:`, workflowResult.error);
        }

        // Process calendar attachments if any
        if (message.attachments && message.attachments.length > 0 && siteId && userId) {
          try {
            const { CalendarAttachmentService } = await import('@/lib/services/calendar/CalendarAttachmentService');
            await CalendarAttachmentService.processAttachments(
              message.attachments,
              siteId,
              userId,
              finalLeadId,
              finalConversationId
            );
          } catch (attachmentError) {
            console.error(`❌ [AgentMail] Error processing attachments:`, attachmentError);
          }
        }

      } catch (error: any) {
        // Log error but don't fail the webhook
        console.error(`❌ [AgentMail] Error in customerSupportWorkflow trigger:`, error);
      }
    })();

    await recordTelemetry('integrations_agentmail', 'up', 'Authenticated AgentMail webhook accepted for processing', Date.now() - startedAt);
    return NextResponse.json(
      { success: true, message_id: message.message_id, event_type: 'message.received' },
      { status: 200 }
    );
  } catch (error: any) {
    if (error instanceof BodyTooLargeError) return NextResponse.json({ success: false, error: 'Payload too large' }, { status: 413 });
    if (error instanceof ResourceLicenseError || error instanceof SiteSetupError) {
      return NextResponse.json({ success: false, error: 'Agent channel unavailable' }, { status: error.status });
    }
    if (processingAuthenticatedEvent) {
      await recordTelemetry('integrations_agentmail', 'down', 'Authenticated AgentMail webhook processing failed', Date.now() - startedAt);
    }
    console.error('[AgentMail] Incoming message processing failed');
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

