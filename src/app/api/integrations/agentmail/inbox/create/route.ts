import { NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/database/supabase-server';
import { authenticateSetupUser, authorizeChannelSetup, channelSetupFailure, readChannelSetupBody, setupSiteId, SiteSetupError } from '@/lib/billing/channel-setup-access';
import { createSiteDomain, createSiteInbox, boundDomain, domainName, inboxUsername, displayName as nameSchema, sharedDomain } from '@/lib/integrations/agentmail/provisioning';
import { checkDomainExists, type CreateDomainResponse } from '@/lib/integrations/agentmail/agentmail-service';

const setup = z.object({ siteId: setupSiteId, domain: domainName, username: inboxUsername, displayName: nameSchema,
  siteName: z.string().max(160).optional() }).strict();

export async function POST(request: Request) {
  try {
    const userId = await authenticateSetupUser(request);
    const { siteId, domain, username, displayName } = setup.parse(await readChannelSetupBody(request));
    await authorizeChannelSetup(siteId, userId);

    // Check if AGENTMAIL_API_KEY is configured
    if (!process.env.AGENTMAIL_API_KEY) {
      console.error('[AgentMail] AGENTMAIL_API_KEY not configured');
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'CONFIGURATION_ERROR',
            message: 'AgentMail API key is not configured',
          },
        },
        { status: 500 }
      );
    }

    let domainId: string | null = null;
    let inboxId: string | null = null;
    let finalStatus: 'active' | 'requested' | 'waiting_for_verification' = 'active';
    let errorMessage: string | null = null;
    let requestedResource: 'domain' | 'inbox' | null = null;
    let domainResponse: CreateDomainResponse | null = null;

    // A provider-global existence check is not evidence that this site owns the domain.
    const domainExists = domain === sharedDomain || await checkDomainExists(domain);

    // Step 2: Create domain if it doesn't exist
    if (!domainExists) {
      console.log(`[AgentMail] Domain does not exist, creating: ${domain}`);
      try {
        domainResponse = await createSiteDomain(siteId, domain, true);
        domainId = domainResponse.domain_id;
        console.log(`[AgentMail] Domain created successfully: ${domainId}`);
      } catch (error: any) {
        if (error instanceof SiteSetupError) throw error;
        console.error('[AgentMail] Error creating domain:', error);
        
        // Check if error indicates quota exceeded or similar
        const errorMsg = error.message || '';
        const isQuotaError = errorMsg.toLowerCase().includes('quota') ||
                            errorMsg.toLowerCase().includes('limit') ||
                            errorMsg.toLowerCase().includes('exceeded');

        if (isQuotaError) {
          console.log('[AgentMail] Domain creation quota error detected, setting status to requested');
          finalStatus = 'requested';
          errorMessage = errorMsg;
          requestedResource = 'domain';
        } else {
          // For other errors, return error response
          return NextResponse.json(
            {
              success: false,
              error: {
                code: 'DOMAIN_CREATION_ERROR',
                message: 'Domain creation could not be confirmed.',
              },
            },
            { status: 500 }
          );
        }
      }
    } else {
      console.log(`[AgentMail] Domain already exists: ${domain}`);
      // Domain exists, set domainId for later use
      if (domain !== sharedDomain) domainResponse = await boundDomain(siteId, domain);
      domainId = domain;
    }

    // Step 3: Create inbox (only if domain was created successfully or already existed)
    if (finalStatus !== 'requested' || requestedResource !== 'domain') {
      console.log(`[AgentMail] Creating inbox: ${username}@${domain}`);
      try {
        const inboxResponse = await createSiteInbox(siteId, domain, username, displayName, domainResponse ?? undefined);
        inboxId = inboxResponse.inbox_id;
        console.log(`[AgentMail] Inbox created successfully: ${inboxId}`);
      } catch (error: any) {
        if (error instanceof SiteSetupError) throw error;
        console.error('[AgentMail] Error creating inbox:', error);
        
        const errorMsg = error.message || '';
        
        // Check if error is due to domain not being verified
        const isDomainNotVerified = error.isDomainNotVerified || 
                                   (errorMsg.toLowerCase().includes('domain') && 
                                    errorMsg.toLowerCase().includes('not verified'));
        
        // Check if error indicates quota exceeded or similar
        const isQuotaError = errorMsg.toLowerCase().includes('quota') ||
                            errorMsg.toLowerCase().includes('limit') ||
                            errorMsg.toLowerCase().includes('exceeded') ||
                            errorMsg.toLowerCase().includes('unavailable');

        if (isDomainNotVerified) {
          console.log('[AgentMail] Domain not verified detected, setting status to waiting_for_verification');
          finalStatus = 'waiting_for_verification';
          errorMessage = errorMsg;
          requestedResource = 'domain';
        } else if (isQuotaError) {
          console.log('[AgentMail] Inbox creation quota error detected, setting status to requested');
          finalStatus = 'requested';
          errorMessage = errorMsg;
          requestedResource = 'inbox';
        } else {
          // For other errors, return error response
          return NextResponse.json(
            {
              success: false,
              error: {
                code: 'INBOX_CREATION_ERROR',
                message: 'Inbox creation could not be confirmed.',
              },
            },
            { status: 500 }
          );
        }
      }
    }

    // Step 4: Update settings.channels.agent_email
    console.log(`[AgentMail] Updating settings.channels.agent_email for site: ${siteId}`);
    try {
      // Get current settings
      const { data: settings, error: getError } = await supabaseAdmin
        .from('settings')
        .select('channels')
        .eq('site_id', siteId)
        .single();

      if (getError) {
        console.error('[AgentMail] Error getting settings:', getError);
        // Don't fail the request if settings update fails, but log it
        console.warn('[AgentMail] Continuing despite settings fetch error');
      } else {
        const currentChannels = settings?.channels || {};

        // Update agent_email channel
        const updatedChannels = {
          ...currentChannels,
          agent_email: {
            status: finalStatus,
            username,
            domain,
            display_name: displayName,
            ...(inboxId && { inbox_id: inboxId }),
            ...(domainId && { domain_id: domainId }),
            created_at: new Date().toISOString(),
            ...(errorMessage && { error_message: errorMessage }),
            // Include DNS records if domain was created and is waiting for verification
            ...(domainResponse && finalStatus === 'waiting_for_verification' && domainResponse.records && {
              dns_records: domainResponse.records,
              domain_status: domainResponse.status,
            }),
          },
        };

        // Update the settings
        const { error: updateError } = await supabaseAdmin
          .from('settings')
          .update({ channels: updatedChannels })
          .eq('site_id', siteId);

        if (updateError) {
          console.error('[AgentMail] Error updating settings:', updateError);
          // Don't fail the request if settings update fails, but log it
          console.warn('[AgentMail] Continuing despite settings update error');
        } else {
          console.log(`[AgentMail] Settings.channels.agent_email updated successfully`);
        }
      }
    } catch (error: any) {
      console.error('[AgentMail] Error updating settings:', error);
      // Don't fail the request if settings update fails, but log it
      console.warn('[AgentMail] Continuing despite settings update error');
    }

    // Step 5: Send notification if status is 'requested' (only for quota errors, not for domain verification)
    if (finalStatus === 'requested' && errorMessage) {
      console.log(`[AgentMail] Sending notification for quota error`);
      try {
        await sendQuotaErrorNotification(siteId, errorMessage, requestedResource || 'unknown');
      } catch (notificationError) {
        console.error('[AgentMail] Error sending notification:', notificationError);
        // Don't fail the request if notification fails
      }
    }

    // Step 6: Return response
    const response: any = {
      success: true,
      status: finalStatus,
      message: finalStatus === 'active'
        ? 'Inbox and domain created successfully'
        : finalStatus === 'waiting_for_verification'
        ? 'Domain created successfully. Please verify the domain by adding the DNS records.'
        : 'Request received but quota limit reached. Status set to requested.',
      ...(inboxId && { inbox_id: inboxId }),
      ...(domainId && { domain_id: domainId }),
    };

    if (finalStatus === 'waiting_for_verification') {
      response.dns_records = domainResponse?.records || [];
      response.domain_status = domainResponse?.status || 'NOT_STARTED';
    } else if (finalStatus === 'requested') {
      response.error = {
        code: 'QUOTA_EXCEEDED',
        message: errorMessage,
        resource: requestedResource,
      };
    }

    console.log(`[AgentMail] Request completed with status: ${finalStatus}`);
    return NextResponse.json(response, { status: 200 });
  } catch (error) { return channelSetupFailure(error); }
}

/**
 * Sends notification when quota error occurs
 */
async function sendQuotaErrorNotification(
  siteId: string,
  errorMessage: string,
  requestedResource: string
): Promise<void> {
  try {
    console.log(`[AgentMail] 📧 Sending quota error notification`);

    const notificationPayload = {
      site_id: siteId,
      error_type: requestedResource === 'domain' 
        ? 'agentmail_domain_quota_exceeded' 
        : 'agentmail_quota_exceeded',
      error_message: errorMessage,
      requested_resource: requestedResource,
      failure_timestamp: new Date().toISOString(),
      priority: 'high',
    };

    // Call the notification endpoint
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
    const notificationUrl = `${baseUrl}/api/notifications/agentmailQuotaError`;

    const response = await fetch(notificationUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(notificationPayload),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`[AgentMail] Failed to send notification:`, {
        status: response.status,
        statusText: response.statusText,
        error: errorText,
      });
      return;
    }

    const result = await response.json();
    console.log(`[AgentMail] ✅ Quota error notification sent successfully:`, {
      success: result.success,
      notificationId: result.notification_id,
    });
  } catch (error) {
    console.error('[AgentMail] Error sending quota error notification:', error);
    throw error;
  }
}
