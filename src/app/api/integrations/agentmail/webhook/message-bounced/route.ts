import { NextRequest, NextResponse } from 'next/server';
import { verifySvixWebhook } from '@/lib/integrations/agentmail/svix-verification';
import { findMessageWithFallback, updateMessageWithAgentMailEvent } from '@/lib/integrations/agentmail/message-updater';
import { findAgentMailSiteIdByInbox } from '@/lib/integrations/agentmail/site-webhook-secret';
import { handleProviderDeliveryNotice } from '@/lib/services/email/provider-delivery-notice';

type BounceRecipient = { address?: unknown; status?: unknown };

function permanentFailedRecipients(type: unknown, subType: unknown, recipients: BounceRecipient[]): string[] {
  if (typeof type !== 'string' || type.toLowerCase() !== 'permanent') return [];
  // Suppression (including prior complaints), policy and unknown subtypes are
  // not evidence that this recipient's mailbox is invalid.
  if (typeof subType !== 'string' || !/^(?:General|NoEmail)$/i.test(subType)) return [];
  return recipients.flatMap(r => {
    if (typeof r?.address !== 'string' || typeof r.status !== 'string') return [];
    // AgentMail documents status "bounced" for Permanent/General. If a code
    // is supplied instead, require an address-specific failure, not any 5xx.
    return /^(?:bounced|failed|5\.(?:1\.(?:1|2|3|6)|2\.1))$/i.test(r.status.trim())
      ? [r.address] : [];
  });
}

/**
 * POST handler for AgentMail message.bounced webhook event
 * Updates the message status when a message bounces
 */
export async function POST(request: NextRequest) {
  try {
    console.log('📩 [AgentMail] message.bounced webhook received');

    // Get raw body for signature verification
    const body = await request.text();

    // Verify the Svix signature before parsing or processing the payload.
    const webhookSecret = process.env.AGENTMAIL_WEBHOOK_SECRET_MESSAGE_BOUNCED;
    const payload = await verifySvixWebhook(body, webhookSecret);
    
    if (!payload) {
      return NextResponse.json(
        { success: false, error: 'Invalid webhook signature' },
        { status: 401 },
      );
    }

    // Validate payload structure
    if (!payload || payload.type !== 'event' || payload.event_type !== 'message.bounced') {
      return NextResponse.json(
        { success: false, error: 'Invalid payload structure' },
        { status: 400 }
      );
    }

    let message = payload.message;
    const bounce = payload.bounce;
    const bounceRecipients: BounceRecipient[] = Array.isArray(bounce?.recipients) ? bounce.recipients : [];

    // Handle 'bounce' object structure if 'message' is missing (common in some provider payloads)
    if (!message && bounce) {
      const recipients = bounceRecipients.map(r => r?.address).filter(address => typeof address === 'string');
      
      // Construct a descriptive bounce reason combining type and sub_type
      let bounceReason = bounce.type || 'Unknown';
      if (bounce.sub_type) {
        bounceReason = `${bounceReason} - ${bounce.sub_type}`;
      }
      
      message = {
        message_id: bounce.message_id,
        inbox_id: bounce.inbox_id,
        thread_id: bounce.thread_id,
        from: undefined, // Not available in bounce object
        to: recipients,
        subject: undefined, // Not available in bounce object
        timestamp: bounce.timestamp,
        bounce_reason: bounceReason,
      };
      
      console.log(`ℹ️ [AgentMail] Parsed 'bounce' object from payload. Message ID: ${message.message_id}`);
    }

    if (!message || !message.message_id) {
      return NextResponse.json(
        { success: false, error: 'Missing message.message_id in payload' },
        { status: 400 }
      );
    }

    // A standalone send might not have a tracking message. Scope the notice to
    // the owner of the *signed bounce inbox*, never to the recipient or tracker.
    const permanentRecipients = permanentFailedRecipients(bounce?.type, bounce?.sub_type, bounceRecipients);
    if (permanentRecipients.length && typeof bounce.inbox_id === 'string' && bounce.inbox_id.trim()) {
      const siteId = await findAgentMailSiteIdByInbox(bounce.inbox_id);
      if (siteId) {
        await handleProviderDeliveryNotice({
          provider: 'agentmail', siteId, eventId: payload.event_id || message.message_id, permanentRecipients,
        });
      }
    }

    // Find message in database with fallback mechanism
    let recipient = Array.isArray(message.to) ? message.to[0] : message.to;
    
    // Ensure recipient is a string and not undefined
    if (!recipient || (Array.isArray(recipient) && recipient.length === 0)) {
      recipient = undefined;
    }
    
    const foundMessage = await findMessageWithFallback(
      message.message_id,
      {
        recipient,
        timestamp: message.timestamp || payload.event_id,
        subject: message.subject,
      }
    );

    if (!foundMessage) {
      console.log(`⚠️ [AgentMail] Message not found: ${message.message_id}`);
      // Return 200 instead of 404 to acknowledge the webhook and prevent Svix from retrying
      return NextResponse.json(
        { success: true, skipped: 'not_found', message_id: message.message_id },
        { status: 200 }
      );
    }

    if (foundMessage.foundViaFallback) {
      console.log(`✅ [AgentMail] Message found via fallback search: ${foundMessage.id}`);
    }

    // Update message with bounced event
    const updateResult = await updateMessageWithAgentMailEvent({
      messageId: foundMessage.id,
      status: 'bounced',
      eventType: 'message.bounced',
      eventMetadata: {
        inbox_id: message.inbox_id,
        thread_id: message.thread_id,
        from: message.from,
        to: message.to,
        subject: message.subject,
        timestamp: message.timestamp,
        bounce_reason: message.bounce_reason || 'Unknown',
      },
      timestamp: message.timestamp || payload.event_id,
      agentmailMessageId: foundMessage.foundViaFallback ? message.message_id : undefined,
    });

    if (!updateResult.success) {
      return NextResponse.json(
        { success: false, error: 'Failed to update message', details: updateResult.error },
        { status: 500 }
      );
    }

    console.log(`✅ [AgentMail] message.bounced processed successfully for message: ${message.message_id}`);

    return NextResponse.json(
      { success: true, message_id: message.message_id, event_type: 'message.bounced' },
      { status: 200 }
    );
  } catch (error: any) {
    console.error('❌ [AgentMail] Error processing message.bounced webhook:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}

