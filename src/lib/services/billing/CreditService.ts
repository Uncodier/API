import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { sendGridService } from '@/lib/services/sendgrid-service';
import { resolveEmailLocale } from '@/lib/i18n/email-locale';
import { platformT } from '@/lib/i18n/email-messages/platform';
import { EmailSendService } from '@/lib/services/email/EmailSendService';
import { formatCreditExhaustionNotice, InsufficientCreditsError } from './credit-exhaustion-message';
import type { CreditExhaustionNotice } from './credit-exhaustion-message';
import { requirementChargeMetadata } from './requirement-charge-context';
import { spendableCreditBalance } from './spendable-credit-balance';

// Preserve the existing import path and error identity without coupling pure helpers to I/O.
export { InsufficientCreditsError } from './credit-exhaustion-message';

export class CreditService {
  /**
   * Automatically notifies the site owner via email when insufficient credits prevent an operation.
   * Reserves at most one attempt per site per 24h and three per recipient per 10m.
   * Durable admission happens before dispatch, including failed/unconfirmed sends.
   */
  private static async notifyInsufficientCredits(siteId: string, required: number, available: number): Promise<void> {
    try {
      if (!siteId) return;

      // 1. Preserve the cooldown for notifications sent before durable admission existed.
      const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

      const { data: recentNotification, error: notifError } = await supabaseAdmin
        .from('notifications')
        .select('id')
        .eq('site_id', siteId)
        .eq('type', 'error')
        .eq('title', 'Insufficient Credits')
        .gte('created_at', twentyFourHoursAgo.toISOString())
        .limit(1);

      if (notifError) {
        console.error(`[CreditService] Error checking recent notifications for site ${siteId}:`, notifError);
        return;
      }

      if (recentNotification && recentNotification.length > 0) {
        // We already sent a notification within the last 24h
        console.log(`[CreditService] Suppressing insufficient credits email for site ${siteId} (debounce active)`);
        return;
      }

      // 2. Fetch site owner information
      const { data: site, error: siteError } = await supabaseAdmin
        .from('sites')
        .select('name, user_id')
        .eq('id', siteId)
        .single();

      if (siteError || !site || !site.user_id) {
        console.error(`[CreditService] Error fetching site owner for site ${siteId}:`, siteError);
        return;
      }

      const { data: userData, error: userError } = await supabaseAdmin.auth.admin.getUserById(site.user_id);
      
      if (userError || !userData?.user?.email) {
        console.error(`[CreditService] Error fetching user email for site ${siteId}:`, userError);
        return;
      }

      const ownerEmail = userData.user.email.trim().toLowerCase();
      const ownerName = userData.user.user_metadata?.name || userData.user.user_metadata?.full_name || 'Site Owner';
      const siteName = site.name || 'Your Site';
      const locale = await resolveEmailLocale({ siteId, userId: site.user_id });

      // 3. Construct the HTML email
      const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://app.uncodie.com';
      const billingUrl = `${baseUrl}/billing`;
      const title = platformT(locale, 'billing.insufficient_credits.title');
      const body = platformT(locale, 'billing.insufficient_credits.body', {
        required,
        available,
      });
      const subject = platformT(locale, 'billing.insufficient_credits.subject', { siteName });
      const hello = platformT(locale, 'common.hello', { name: ownerName });
      
      const emailHtml = `
      <!DOCTYPE html>
      <html lang="${locale}">
      <head>
        <meta charset="utf-8">
        <style>
        :root { color-scheme: light only; }

    .email-header {
      background-color: #1e1e2d !important;
      background-image: linear-gradient(#1e1e2d, #1e1e2d) !important;
    }
    .email-header-title,
    .email-header h1 {
      color: #f0f0f5 !important;
      -webkit-text-fill-color: #f0f0f5 !important;
    }
    .email-header-sub,
    .email-header p {
      color: #a1a1aa !important;
      -webkit-text-fill-color: #a1a1aa !important;
    }

    .email-card {
      background-color: #ffffff !important;
      background-image: linear-gradient(#ffffff, #ffffff) !important;
      color: #111111 !important;
    }

    .email-heading {
      color: #111111 !important;
      -webkit-text-fill-color: #111111 !important;
    }
    .email-text {
      color: #111111 !important;
      -webkit-text-fill-color: #111111 !important;
    }
    .email-muted,
    .email-subtle {
      color: #52525b !important;
      -webkit-text-fill-color: #52525b !important;
    }

    .email-panel {
      background-color: #f0f0f5 !important;
      background-image: linear-gradient(#f0f0f5, #f0f0f5) !important;
      border: 1px solid #e4e4e7 !important;
      color: #111111 !important;
    }
    .email-panel,
    .email-panel .email-text,
    .email-panel .email-heading,
    .email-panel div,
    .email-panel p,
    .email-panel span:not(.email-badge):not(.email-cta-label),
    .email-panel strong {
      color: #111111 !important;
      -webkit-text-fill-color: #111111 !important;
    }

    .email-code-box {
      background-color: #f4ffe5 !important;
      background-image: linear-gradient(#f4ffe5, #f4ffe5) !important;
      border: 1px solid #c6f08a !important;
    }
    .email-code-label {
      color: #3f6212 !important;
      -webkit-text-fill-color: #3f6212 !important;
    }
    .email-code-value {
      color: #111111 !important;
      -webkit-text-fill-color: #111111 !important;
    }

    .email-label {
      color: #3f6212 !important;
      -webkit-text-fill-color: #3f6212 !important;
      font-weight: 600 !important;
    }

    .email-badge {
      display: inline-block !important;
      background-color: #90ff17 !important;
      background-image: linear-gradient(#90ff17, #90ff17) !important;
      box-shadow: inset 0 0 0 999px #90ff17 !important;
      color: #000000 !important;
      -webkit-text-fill-color: #000000 !important;
      border: 0 !important;
    }

    .email-link {
      color: #000000 !important;
      -webkit-text-fill-color: #000000 !important;
    }

    .email-cta-td {
      background-color: #000000 !important;
      background-image: linear-gradient(#000000, #000000) !important;
      box-shadow: inset 0 0 0 999px #000000 !important;
    }
    .email-cta {
      background-color: #000000 !important;
      background-image: linear-gradient(#000000, #000000) !important;
      box-shadow: inset 0 0 0 999px #000000 !important;
      color: #ffffff !important;
      -webkit-text-fill-color: #ffffff !important;
      border: 0 !important;
    }
    .email-cta-label,
    .email-cta span {
      color: #ffffff !important;
      -webkit-text-fill-color: #ffffff !important;
    }
        
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h2 style="margin: 0; color: #991b1b;">${EmailSendService.escapeHtml(title)}</h2>
          </div>
          <div class="content">
            <p>${EmailSendService.escapeHtml(hello)}</p>
            <p>${EmailSendService.escapeHtml(body)}</p>
            <p><strong>${EmailSendService.escapeHtml(siteName)}</strong></p>
            <div class="stats">
              <p style="margin: 5px 0;"><strong>${required}</strong> / ${available}</p>
            </div>
            <div style="text-align: center;">
              <a href="${EmailSendService.escapeAttr(billingUrl)}" class="button">Billing</a>
            </div>
          </div>
        </div>
      </body>
      </html>
      `;

      // 4. Atomically reserve both rolling limits before contacting the provider.
      // Never derive the identity from credit amounts: repeated blocked operations
      // with different costs must still share the site's 24-hour cooldown.
      const { data: admission, error: admissionError } = await supabaseAdmin.rpc(
        'claim_insufficient_credit_email', {
          p_site_id: siteId,
          p_recipient_hash: createHash('sha256').update(ownerEmail).digest('hex'),
          p_owner_id: site.user_id,
        },
      );
      if (admissionError || !admission || typeof admission.acquired !== 'boolean'
        || (admission.acquired && (typeof admission.idempotency_key !== 'string'
          || !admission.idempotency_key.trim()))) {
        // Fail closed: database outages must not turn blocked operations into spam.
        console.error(`[CreditService] Insufficient credits email admission unavailable for site ${siteId}`);
        return;
      }
      if (!admission.acquired) {
        console.log(`[CreditService] Suppressing insufficient credits email for site ${siteId} (send limit active)`);
        return;
      }

      console.log(`[CreditService] Sending insufficient credits email for site ${siteId}`);
      const emailResult = await sendGridService.sendEmail({
        to: ownerEmail,
        subject,
        html: emailHtml,
        idempotencyKey: admission.idempotency_key,
        categories: ['billing', 'system-notification', 'insufficient-credits'],
        customArgs: { siteId, notificationType: 'insufficient_credits', locale }
      });

      if (!emailResult.success) {
        console.error(`[CreditService] Failed to send insufficient credits email:`, emailResult.error);
        // The provider may already have accepted the email. Keep both reservations;
        // no automatic retry or release can safely infer that nothing was sent.
        return;
      }

      // 5. Log the user-visible notification; admission does not depend on this write.
      const { error: insertError } = await supabaseAdmin.from('notifications').insert({
        site_id: siteId,
        user_id: site.user_id,
        title: 'Insufficient Credits',
        message: body,
        type: 'error',
        severity: 3,
        action_url: '/billing',
        is_read: false
      });

      if (insertError) {
        console.error(`[CreditService] Failed to insert insufficient credits notification for site ${siteId}:`, insertError);
      }

    } catch (error) {
      console.error(`[CreditService] Unhandled error in notifyInsufficientCredits:`, error);
    }
  }

  /**
   * Pre-check only (not a reservation). Billing failures are ordinary Errors;
   * only a successfully renewed and read, valid balance can establish a shortage.
   */
  static async requireCredits(siteId: string, required: number): Promise<void> {
    if (typeof siteId !== 'string' || !siteId.trim() || !Number.isFinite(required) || required < 0) {
      throw new Error('Invalid siteId or required credits');
    }

    let available: number | null;
    try {
      // An RPC failure must not fall back to spending stale, expired credits.
      const { data: renewal, error: renewalError } = await supabaseAdmin.rpc(
        'renew_site_plan_credits', { p_site_id: siteId },
      );
      if (renewalError || renewal?.success !== true) throw new Error('Credit renewal unavailable');

      const { data: billing, error } = await supabaseAdmin
        .from('billing')
        .select('credits_available,account_balance')
        .eq('site_id', siteId)
        .single();
      if (error || !billing) throw new Error('Billing record unavailable');
      available = spendableCreditBalance(billing);
    } catch {
      // Do not expose provider errors or misclassify an I/O exception as a shortage.
      throw new Error('Unable to verify billing credits');
    }

    if (available === null) {
      throw new Error('Invalid billing credit balance');
    }
    if (available < required) {
      this.notifyInsufficientCredits(siteId, required, available).catch(console.error);
      throw new InsufficientCreditsError(`Not enough credits. Available: ${available}, Required: ${required}`);
    }
  }

  /** Platform Assistant preflight, including known unpaid generation deductions. Not a reservation. */
  static async requireAssistantInferenceCredits(siteId: string): Promise<void> {
    let decision: { admitted: boolean; available: number; required: number };
    try {
      const { data, error } = await supabaseAdmin.rpc('check_assistant_inference_credits', { p_site_id: siteId });
      if (error || typeof data?.admitted !== 'boolean' || !Number.isFinite(data.available) ||
          !Number.isFinite(data.required) || data.required < 0.001) throw new Error();
      decision = data;
    } catch {
      throw new Error('Unable to verify assistant inference credits');
    }
    if (!decision.admitted) {
      this.notifyInsufficientCredits(siteId, decision.required, decision.available).catch(console.error);
      throw new InsufficientCreditsError('Insufficient credits for assistant execution');
    }
  }

  /** Boolean compatibility API: all validation failures remain false. */
  static async validateCredits(siteId: string, requiredCredits: number): Promise<boolean> {
    try {
      await this.requireCredits(siteId, requiredCredits);
      return true;
    } catch {
      return false;
    }
  }

  /** Best-effort, read-only notice. Unavailable fields remain null, never assumed zero. */
  static async getCreditExhaustionNotice(siteId: string): Promise<CreditExhaustionNotice> {
    if (typeof siteId !== 'string' || !siteId.trim()) return formatCreditExhaustionNotice();
    try {
      const { data: billing, error } = await supabaseAdmin
        .from('billing')
        .select('credits_available,account_balance,status,plan_credit_period_end,plan_credit_allowance,stripe_subscription_id,subscription_status,billing_interval,paid_subscription_period_end')
        .eq('site_id', siteId)
        .single();
      return formatCreditExhaustionNotice(error ? null : billing);
    } catch {
      return formatCreditExhaustionNotice();
    }
  }

  /**
   * Deduct credits using the secure RPC. Throws InsufficientCreditsError if it fails.
   */
  static async deductCredits(
    siteId: string,
    amount: number,
    transactionType: string,
    description: string,
    metadata: Record<string, any> = {}
  ): Promise<{ success: boolean; remaining?: number; error?: string }> {
    if (!siteId || !Number.isFinite(amount) || amount <= 0) {
      return { success: false, error: 'Invalid siteId or amount' };
    }

    const { data, error } = await supabaseAdmin.rpc('deduct_credits', {
      p_site_id: siteId,
      p_amount: amount,
      p_type: transactionType,
      p_description: description,
      p_metadata: { ...metadata, ...requirementChargeMetadata(siteId) }
    });

    if (error) {
      console.error(`[CreditService] RPC Error during deduction:`, error);
      return { success: false, error: error.message };
    }

    if (!data?.success) {
      if (!data) return { success: false, error: 'Invalid credit deduction response' };
      if (data.error === 'Insufficient credits') {
        // Fire-and-forget the notification
        this.notifyInsufficientCredits(siteId, data.required, data.available).catch(console.error);
        throw new InsufficientCreditsError(`Not enough credits. Available: ${data.available}, Required: ${data.required}`);
      }
      return { success: false, error: data.error };
    }

    return { success: true, remaining: data.remaining };
  }

  /**
   * Helper constants for pricing
   */
  static PRICING = {
    ENRICHMENT_BASIC: 0.1,
    ENRICHMENT_PHONE: 0.25,
    PERSON_ROLE_SEARCH: 0.1,
    PLACES_SEARCH: 0.1,
    WEB_SEARCH: 0.1, // Existing commercial rate; Azure provider usage is reported separately.
    // Compatibility estimates only. Final agent billing uses platform cost × 1.25,
    // never token counts; see agent-pricing.ts and openrouter-usage-billing.ts.
    ASSISTANT_INPUT_TOKEN_MILLION: 1.0,
    ASSISTANT_OUTPUT_TOKEN_MILLION: 20.0,
    SANDBOX_HOUR: 0.5, // 0.5 credits per hour of sandbox usage
    IMAGE_GENERATION: 0.1,
    VIDEO_GENERATION_MINUTE: 24.0, // Veo 3.1 Standard: $0.40/sec = $24/min. (1 credit = $1)
    AUDIO_GENERATION_MINUTE: 2.0,
    AUDIO_TRANSCRIPTION: 0.1,
    FRAME_EXTRACTION: 0.1,
  };
}
