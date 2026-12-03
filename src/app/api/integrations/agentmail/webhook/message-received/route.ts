import { NextRequest, NextResponse } from 'next/server';
import { verifySvixWebhook } from '@/lib/integrations/agentmail/svix-verification';
import { supabaseAdmin } from '@/lib/database/supabase-server';
import { WorkflowService } from '@/lib/services/workflow-service';
import { findMessageByAgentMailId } from '@/lib/integrations/agentmail/message-updater';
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
    const body = await request.text();
    if (body.length > 1_000_000) {
      return NextResponse.json(
        { success: false, error: 'Webhook payload is too large' },
        { status: 413 },
      );
    }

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
    if (!message || !message.message_id) {
      return NextResponse.json(
        { success: false, error: 'Missing message.message_id in payload' },
        { status: 400 }
      );
    }
    processingAuthenticatedEvent = true;

    console.log(`📨 [AgentMail] Processing incoming message: ${message.message_id}`);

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

    // Check if message was already processed (prevent duplicates)
    const existingMessage = await findMessageByAgentMailId(message.message_id);
    if (existingMessage) {
      console.log(`⚠️ [AgentMail] Message ${message.message_id} already processed, skipping duplicate`);
      await recordTelemetry('integrations_agentmail', 'up', 'Authenticated AgentMail duplicate acknowledged', Date.now() - startedAt);
      return NextResponse.json(
        { 
          success: true, 
          message_id: message.message_id, 
          event_type: 'message.received', 
          skipped: 'duplicate',
          existing_message_id: existingMessage.id
        },
        { status: 200 }
      );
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

    // Get site_id from inbox_id or domain
    let siteId: string | undefined = verificationContext.siteId || undefined;
    let userId: string | undefined;

    // First try to find by inbox_id
    if (!siteId && message.inbox_id) {
      const { data: settings, error: settingsError } = await supabaseAdmin
        .from('settings')
        .select('site_id')
        .filter('channels->agent_email->>inbox_id', 'eq', message.inbox_id)
        .single();

      if (!settingsError && settings) {
        siteId = settings.site_id;
      } else {
        console.warn(`⚠️ [AgentMail] inbox_id not found in settings: ${message.inbox_id}`);
        
        // Si inbox_id lookup failed, try to find by domain
        // Extract domain from inbox_id (format: username@domain.com)
        const inboxIdStr = String(message.inbox_id);
        const domainMatch = inboxIdStr.match(/@(.+)$/);
        if (domainMatch && domainMatch[1]) {
          const domain = domainMatch[1].toLowerCase().trim();
          console.log(`🔍 [AgentMail] Trying to find site_id by domain: ${domain}`);
          
          const { data: settingsByDomain, error: domainError } = await supabaseAdmin
            .from('settings')
            .select('site_id')
            .filter('channels->agent_email->>domain', 'eq', domain)
            .single();

          if (!domainError && settingsByDomain) {
            siteId = settingsByDomain.site_id;
            console.log(`✅ [AgentMail] Found site_id by domain: ${siteId}`);
          } else {
            console.warn(`⚠️ [AgentMail] Domain not found in settings: ${domain}`);
          }
        }
      }
    }


    // Get user_id from site if we found a site_id
    if (siteId) {
      const { data: site, error: siteError } = await supabaseAdmin
        .from('sites')
        .select('user_id')
        .eq('id', siteId)
        .single();
      
      if (!siteError && site) {
        userId = site.user_id;
      }
    }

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

    if (!siteId && !userId && !email) {
      console.warn(`⚠️ [AgentMail] No identifiers found (site_id, userId, or email), skipping workflow`);
      return NextResponse.json(
        { success: true, message_id: message.message_id, event_type: 'message.received', skipped: 'no_identifiers' },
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
          console.log(`ℹ️ [AgentMail] No lead found for email: ${email}`);
        }
      } catch (error: any) {
        console.warn(`⚠️ [AgentMail] Error finding lead/conversation:`, error.message);
        // Continue without lead/conversation - workflow will create them if needed
      }
    }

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
    if (processingAuthenticatedEvent) {
      await recordTelemetry('integrations_agentmail', 'down', 'Authenticated AgentMail webhook processing failed', Date.now() - startedAt);
    }
    console.error('❌ [AgentMail] Error processing message.received webhook:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}

