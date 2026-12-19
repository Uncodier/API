import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assertAutomationSendAllowed, AutomationSendSuppressed, automationSkippedResult } from '@/lib/services/channels/automation-send-guard';
import { getLeadById } from '@/lib/database/lead-db';
import {
  type ContentPlaceholderPolicy,
  fetchSiteNameForMerge,
  personalizeMergeSubjectAndMessage,
  placeholderPolicyToMergePolicy,
} from '@/lib/messaging/lead-merge-fields';
import { EmailSendService } from '@/lib/services/email/EmailSendService';
import { EmailSignatureService } from '@/lib/services/email/EmailSignatureService';
import { SyncedObjectsService } from '@/lib/services/synced-objects/SyncedObjectsService';
import { AgentMailSendService } from '@/lib/services/email/AgentMailSendService';
import { validateEmailAttachments, type EmailAttachment } from '@/lib/services/email/email-attachments';
import { validateOutboundMedia, type OutboundMediaInput } from '@/lib/services/channels/outbound-media';
import { validateResponseFormat } from '@/lib/services/channels/response-format';
import { resolveEmailMediaAttachment } from '@/lib/services/channels/email-media';
import { requireSavedOutboundMedia } from '@/lib/services/channels/saved-outbound-media';
import { dispatchNativeMedia } from '@/lib/services/channels/native-media-delivery';
import { ResourceLicenseError, isLicensedChannelConnection } from '@/lib/billing/licensed-resources';
import { requireDefaultChannels } from '@/lib/billing/default-channels';
import { exactEmailContent } from '@/lib/messaging/exact-email-content';
import { isAcceptedZavuMessage } from '@/lib/messaging/exact-zavu-response';
import { sendChannelMessage } from '@/lib/services/zavu/client';
import {
  acquireEmailSendPermit,
  releaseEmailSendPermit,
} from '@/lib/services/email/email-send-rate-limit';

export interface SendEmailCoreParams extends OutboundMediaInput {
  attachments?: EmailAttachment[];
  message_id?: string;
  email: string;
  subject: string;
  message: string;
  from?: string;
  agent_id?: string;
  conversation_id?: string;
  lead_id?: string;
  site_id: string;
  instance_id?: string;
  /** When true (e.g. newsletter sends), do not append agent/site HTML signature. */
  omit_signature?: boolean;
  /** When lead_id is set, policy for unknown {{...}} tokens. Defaults to strip_tokens. */
  placeholder_policy?: ContentPlaceholderPolicy;
  /** Setup claims forbid fallback after an ambiguous provider attempt. */
  disable_provider_fallback?: boolean;
}

export interface SendEmailCoreResult {
  skipped?: boolean;
  delivered?: boolean;
  reason?: string;
  success: boolean;
  status?: string;
  envelope_id?: string;
  email_id?: string;
  external_message_id?: string;
  error?: { code: string; message: string };
}

function licenseFailure(error: unknown): SendEmailCoreResult {
  return error instanceof ResourceLicenseError && error.status === 403
    ? { success: false, error: { code: 'EXPLICIT_CHANNEL_REQUIRED', message: 'Select an explicitly licensed email connection.' } }
    : { success: false, error: { code: 'EMAIL_CHANNEL_LOOKUP_FAILED', message: 'Could not verify the site email channels.' } };
}

/**
 * Core logic to send email from agent - callable directly (assistant) or via HTTP (API).
 * Avoids fetch round-trip when assistant runs server-side.
 */
export async function sendEmailCore(params: SendEmailCoreParams): Promise<SendEmailCoreResult> {
  const {
    email,
    from,
    subject,
    message,
    agent_id,
    conversation_id,
    lead_id,
    site_id,
    instance_id,
    omit_signature = false,
    placeholder_policy,
  } = params;

  if (typeof site_id !== 'string' || !site_id) return { success: false, error: { code: 'INVALID_REQUEST', message: 'site_id is required' } };
  // This adapter has no exact connection parameter. All three paths (including
  // automatically selecting the only Zavu sender) are default channel sends.
  let siteSettings;
  try { siteSettings = await requireDefaultChannels(site_id); } catch (error) { return licenseFailure(error); }

  let attachments: EmailAttachment[] | undefined;
  try {
    attachments = validateEmailAttachments(params.attachments);
    validateResponseFormat(params.response_format, 'email');
    const media = await validateOutboundMedia(params, 'email');
    await requireSavedOutboundMedia(params, 'email', media);
    if (media && attachments?.length) throw new Error('Use media_url or attachments, not both');
    if (media) attachments = validateEmailAttachments([await resolveEmailMediaAttachment(media)]);
  } catch (error) {
    return { success: false, error: { code: 'INVALID_REQUEST', message: (error as Error).message } };
  }
  if (!email || !subject || typeof message !== 'string' || (!message && !attachments?.length) || !site_id) {
    return {
      success: false,
      error: { code: 'INVALID_REQUEST', message: 'email, subject, message, and site_id are required' },
    };
  }

  try { await assertAutomationSendAllowed(params); }
  catch (error) {
    if (error instanceof AutomationSendSuppressed) return automationSkippedResult(error);
    throw error;
  }

  try {
    const { resolveEmailLocale, buildComposeLanguageInstruction } = await import('@/lib/i18n/email-locale');
    const locale = await resolveEmailLocale({ siteId: site_id, leadId: lead_id });
    console.log(`[sendEmail] Outbound locale=${locale}. ${buildComposeLanguageInstruction(locale)}`);
  } catch (err) {
    console.warn('[sendEmail] Could not resolve email locale:', err);
  }

  if (email !== 'no-email@example.com' && !EmailSendService.isValidEmail(email)) {
    return {
      success: false,
      error: { code: 'INVALID_REQUEST', message: 'Invalid recipient email format' },
    };
  }

  let effectiveSubject = subject;
  
  // If message doesn't look like HTML, assume it's Markdown and convert it.
  // We use a simple heuristic to detect HTML tags.
  // We will NOT use markdownToHtml here directly because EmailSendService.renderMessageWithLists 
  // is called downstream and it ALSO does markdown parsing, leading to double-parsing.
  let effectiveMessage = message;

  if (lead_id) {
    const lead = await getLeadById(lead_id);
    if (!lead) {
      return {
        success: false,
        error: { code: 'LEAD_NOT_FOUND', message: 'Lead not found for merge fields' },
      };
    }
    const siteName = await fetchSiteNameForMerge(site_id);
    const mergePol = placeholderPolicyToMergePolicy(placeholder_policy);
    const merged = personalizeMergeSubjectAndMessage(subject, effectiveMessage, lead, siteName, mergePol);
    if (merged.aborted) {
      return {
        success: false,
        status: 'skipped',
        error: {
          code: 'PLACEHOLDERS_UNRESOLVED',
          message: `Unresolved merge fields: ${merged.unresolved.join(', ')}`,
        },
      };
    }
    effectiveSubject = merged.subject ?? subject;
    effectiveMessage = merged.message;
  }

  const agentEmailConfig = siteSettings.channels?.agent_email || siteSettings.channels?.agent_mail || siteSettings.channels?.agent;
  const isAgentEmailActive = agentEmailConfig && (String(agentEmailConfig.status) === 'active' || String(agentEmailConfig.status) === 'synced') && agentEmailConfig.enabled !== false;
  const configuredEmail = siteSettings.channels?.email?.email;
  const connections = siteSettings.channels?.connections;
  const hasZavuEmail = email !== 'no-email@example.com' && Array.isArray(connections)
    && connections.some(connection => connection?.type === 'email' && typeof connection.zavu_sender_id === 'string'
      && connection.zavu_sender_id.trim());
  const sendPermit = await acquireEmailSendPermit({
    instanceId: instance_id,
    siteId: site_id,
    email,
  });
  if (!sendPermit.acquired) {
    console.log(`[sendEmail] Rate limited for key: ${sendPermit.key}`);
    return {
      success: false,
      error: { code: 'RATE_LIMITED', message: 'Email skipped due to rate limit (once per hour per instance per email).' },
    };
  }

  // Saved outbound messages already own their tracking and delivery metadata.
  let trackingId: string | undefined = params.message_id;
  if (!trackingId && conversation_id) {
    try {
      const { data: newMessage } = await supabaseAdmin
        .from('messages')
        .insert([{
          conversation_id, lead_id, agent_id, content: effectiveMessage, role: 'assistant',
          custom_data: {
            subject: effectiveSubject,
            recipient: email,
            sender: configuredEmail || 'pending',
            source: 'email_tool',
          },
        }])
        .select('id')
        .single();
      if (newMessage) trackingId = newMessage.id;
    } catch (err) {
      console.warn(`[SEND_EMAIL] Tracking message error:`, err);
    }
  }

  if (isAgentEmailActive && process.env.AGENTMAIL_API_KEY) {
    const username = agentEmailConfig.username || agentEmailConfig.data?.username;
    const domain = agentEmailConfig.domain || agentEmailConfig.data?.domain;

    if (username && domain) {
      try {
        const signature = omit_signature
          ? { formatted: '' as string }
          : await EmailSignatureService.generateAgentSignature(site_id, from).catch(() => ({ formatted: '' }));

        const dispatch = async () => {
          await requireDefaultChannels(site_id);
          return AgentMailSendService.sendViaAgentMail({
            attachments,
            automationIdentity: params,
            email,
            subject: effectiveSubject,
            message: effectiveMessage,
            agent_id,
            conversation_id,
            lead_id,
            site_id,
            username,
            domain,
            senderEmail: `${username}@${domain}`,
            signatureHtml: omit_signature ? undefined : signature.formatted,
            trackingId,
            preserveMessageMetadata: Boolean(params.message_id),
          });
        };
        const result = attachments?.length ? await dispatchNativeMedia(params, 'agentmail', dispatch,
          sent => ({ id: sent.success ? sent.external_message_id : undefined })) : await dispatch();

        return result;
      } catch (error: any) {
        if (error instanceof AutomationSendSuppressed) {
          await releaseEmailSendPermit(sendPermit);
          return automationSkippedResult(error);
        }
        if (error instanceof ResourceLicenseError) {
          await releaseEmailSendPermit(sendPermit);
          return licenseFailure(error);
        }
        console.error(`[SEND_EMAIL] AgentMail error:`, error);
        // An ambiguous native attachment attempt must never resend via SMTP.
        if ((!hasZavuEmail && !configuredEmail) || params.disable_provider_fallback || params.media_url || attachments?.length) {
          await releaseEmailSendPermit(sendPermit);
          return {
            success: false,
            error: { code: 'AGENTMAIL_FAILED', message: error.message },
          };
        }
        console.warn(`[SEND_EMAIL] Checking alternative email channels after AgentMail error`);
      }
    }
  }

  if (hasZavuEmail) {
    let senderId: string | undefined;
    try {
      const { channels } = await requireDefaultChannels(site_id);
      senderId = channels.connections.find(connection => isLicensedChannelConnection('email', connection)
        && connection.metadata?.emailChannelActive !== false
        && typeof connection.zavu_sender_id === 'string' && connection.zavu_sender_id.trim())?.zavu_sender_id;
    } catch {
      await releaseEmailSendPermit(sendPermit);
      return { success: false, error: { code: 'EMAIL_CHANNEL_LOOKUP_FAILED', message: 'Could not verify the site email channels' } };
    }

    if (senderId) {
      let attempted = false;
      try {
        const signature = omit_signature ? '' : (await EmailSignatureService.generateAgentSignature(site_id, from)
          .catch(() => ({ formatted: '' }))).formatted;
        const siteName = await fetchSiteNameForMerge(site_id);
        const { text, htmlBody } = exactEmailContent(effectiveMessage, siteName || '', signature, trackingId);
        const dispatch = async (): Promise<SendEmailCoreResult> => {
          try {
            await assertAutomationSendAllowed(params);
          } catch (error) {
            if (error instanceof AutomationSendSuppressed) return automationSkippedResult(error);
            throw error;
          }
          const live = await requireDefaultChannels(site_id);
          if (!live.channels.connections.some(row => isLicensedChannelConnection('email', row)
            && row.zavu_sender_id === senderId && row.metadata?.emailChannelActive !== false)) throw new ResourceLicenseError();
          attempted = true;
          const sent = await sendChannelMessage({ to: email, channel: 'email', senderId, subject: effectiveSubject,
            text, htmlBody, ...(attachments?.length ? { attachments } : {}),
            ...(params.message_id ? { idempotencyKey: `send-email:${site_id}:${params.message_id}` } : {}) });
          if (!isAcceptedZavuMessage(sent)) throw new Error('Zavu did not confirm acceptance');
          // As on SMTP/AgentMail, keep evidence for later DSNs even for sends
          // without a conversation. A receipt write failure must not resend.
          try {
            await SyncedObjectsService.createObject({
              external_id: sent.message.id, site_id, object_type: 'sent_email', status: 'processed', provider: 'zavu',
              metadata: { recipient: email, sent_at: new Date().toISOString(), conversation_id, lead_id, sender_id: senderId },
            });
          } catch {
            console.warn('[SEND_EMAIL] Could not save the accepted Zavu email receipt');
          }
          return { success: true, status: sent.message.status, email_id: sent.message.id, external_message_id: sent.message.id };
        };
        const result = attachments?.length ? await dispatchNativeMedia(params, 'zavu', dispatch, sent => ({
          id: sent.external_message_id, skipped: sent.skipped,
          status: ['queued', 'sending'].includes(sent.status || '') ? 'pending' : 'sent',
        })) : await dispatch();
        if (result.skipped) await releaseEmailSendPermit(sendPermit);
        return result;
      } catch {
        // An unconfirmed Zavu attempt may have been accepted. Do not resend via SMTP.
        if (!attempted) await releaseEmailSendPermit(sendPermit);
        return { success: false, error: { code: 'ZAVU_EMAIL_FAILED', message: 'Zavu email delivery could not be confirmed' } };
      }
    }
  }

  if (!configuredEmail || !EmailSendService.isValidEmail(configuredEmail)) {
    await releaseEmailSendPermit(sendPermit);
    return {
      success: false,
      error: { code: 'EMAIL_NOT_CONFIGURED', message: 'Valid SMTP email not configured' },
    };
  }

  const signature = omit_signature
    ? { formatted: '' as string }
    : await EmailSignatureService.generateAgentSignature(site_id, from).catch(() => ({ formatted: '' }));

  if (trackingId && !params.message_id) {
    try {
      await supabaseAdmin
        .from('messages')
        .update({
          custom_data: {
            subject: effectiveSubject,
            recipient: email,
            sender: configuredEmail,
            source: 'smtp_tool',
          },
        })
        .eq('id', trackingId);
    } catch (updateErr) {
      console.warn(`[SEND_EMAIL] Error updating tracking message for SMTP fallback:`, updateErr);
    }
  }

  const emailParams: any = {
    attachments,
    automationIdentity: params,
    email,
    from: from || '',
    fromEmail: configuredEmail,
    subject: effectiveSubject,
    message: effectiveMessage,
    signatureHtml: omit_signature ? undefined : signature.formatted,
    agent_id,
    conversation_id,
    lead_id,
    site_id,
    trackingId,
  };

  let result;
  try {
    const dispatch = async () => {
      await requireDefaultChannels(site_id);
      return EmailSendService.sendEmail(emailParams);
    };
    result = attachments?.length ? await dispatchNativeMedia(params, 'smtp', dispatch,
      sent => ({ id: sent.success ? sent.envelope_id || sent.email_id : undefined, skipped: sent.skipped })) : await dispatch();
  } catch (error) {
    await releaseEmailSendPermit(sendPermit);
    if (error instanceof ResourceLicenseError) return licenseFailure(error);
    throw error;
  }
  if (!result.success) {
    await releaseEmailSendPermit(sendPermit);
    return { success: false, error: result.error };
  }
  if (result.skipped) {
    await releaseEmailSendPermit(sendPermit);
    return result;
  }

  const externalId = result.envelope_id || result.email_id;
  if (externalId && result.status === 'sent') {
    try {
      await SyncedObjectsService.createObject({
        external_id: externalId, site_id, object_type: 'sent_email', status: 'processed', provider: 'smtp_send_service',
        metadata: {
          recipient: result.recipient, sender: result.sender, subject: result.subject,
          message_preview: result.message_preview, sent_at: result.sent_at,
          agent_id, conversation_id, lead_id, smtp_message_id: result.email_id,
          envelope_id: result.envelope_id, source: 'api_send', processed_at: new Date().toISOString(),
        },
      });
    } catch (syncError) {
      console.warn(`[SEND_EMAIL] SyncedObject error:`, syncError);
    }
  }

  return { ...result, external_message_id: externalId };
}

