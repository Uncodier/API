import { createHash } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { sendGridService } from '@/lib/services/sendgrid-service';
import { resolveEmailLocale } from '@/lib/i18n/email-locale';
import { platformT } from '@/lib/i18n/email-messages/platform';
import { EmailSendService } from '@/lib/services/email/EmailSendService';
import { formatCreditExhaustionNotice, InsufficientCreditsError } from './credit-exhaustion-message';
import type { CreditExhaustionNotice } from './credit-exhaustion-message';
import { requirementChargeMetadata, requirementToolAdmission } from './requirement-charge-context';
import { takeSearchCharge } from './search-charge-context';
import { AssistantExecutionBoundaryError } from '../robot-instance/assistant-execution-boundary';
import { spendableCreditBalance } from './spendable-credit-balance';

// Preserve the existing import path and error identity without coupling pure helpers to I/O.
export { InsufficientCreditsError } from './credit-exhaustion-message';

export class CreditService {
  /**
   * Automatically notifies the site owner via email when insufficient credits prevent an operation.
   * One attempt per shortage, at most one per recipient and site in 24 hours.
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
      const ownerName = userData.user.user_metadata?.name || userData.user.user_metadata?.full_name;
      const siteName = site.name || 'Makinari';
      const locale = await resolveEmailLocale({ siteId, userId: site.user_id });
      const billingUrl = new URL('/billing', process.env.NEXT_PUBLIC_APP_URL || 'https://app.makinari.com').href;
      const t = (key: string) => platformT(locale, `billing.insufficient_credits.${key}`, { siteName });
      const subject = t('subject');
      const hello = ownerName ? platformT(locale, 'common.hello', { name: ownerName }) : platformT(locale, 'common.hello_generic');
      const body = t('body');
      const escape = (text: string) => EmailSendService.escapeHtml(text);
      const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 });
      const amount = (value: number) => value > 0 && value < 0.0001 ? `< ${format.format(0.0001)}` : format.format(value);
      const row = (key: string, value: number) => `<tr>
        <td style="padding:12px;color:#475569">${escape(t(key))}</td>
        <td align="right" style="padding:12px;font-weight:bold">${escape(amount(value))}</td></tr>`;
      const emailHtml = `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1"></head>
        <body style="margin:0;padding:24px 12px;background:#f1f5f9;color:#172033;font:16px/1.55 Arial,sans-serif">
        <div style="max-width:520px;margin:auto;background:white;border-radius:16px;padding:28px">
          <strong style="color:#047857">${escape(siteName)}</strong>
          <h1 style="font-size:24px;margin:16px 0">${escape(t('title'))}</h1>
          <p>${escape(hello)}</p><p>${escape(body)}</p>
          <table width="100%" cellspacing="0" style="background:#f8fafc;border-radius:8px;font-size:15px">
            ${row('available', available)}${row('required', required)}
          </table>
          <a href="${EmailSendService.escapeAttr(billingUrl)}" style="display:inline-block;margin-top:24px;padding:12px 20px;background:#047857;color:white;text-decoration:none;border-radius:8px;font-weight:bold">${escape(t('cta'))}</a>
        </div></body></html>`;

      // Reserve before sending. A failed or ambiguous delivery never releases the gate.
      const { data: admission, error: admissionError } = await supabaseAdmin.rpc(
        'claim_insufficient_credit_email', {
          p_site_id: siteId,
          p_recipient_hash: createHash('sha256').update(ownerEmail).digest('hex'),
          p_owner_id: site.user_id,
          p_required: required,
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
  ): Promise<{ success: boolean; remaining?: number; error?: string; alreadyDebited?: true }> {
    if (!siteId || !Number.isFinite(amount) || amount <= 0) {
      return { success: false, error: 'Invalid siteId or amount' };
    }

    const admission = requirementToolAdmission(siteId);
    const operation = transactionType === 'web_search' ? takeSearchCharge(siteId,metadata.query_sha256) : undefined;
    const params = {
      ...admission?.scope,
      p_site_id: siteId,
      p_amount: amount,
      p_type: transactionType,
      p_description: description,
      p_metadata: { ...metadata, ...requirementChargeMetadata(siteId) }
    };
    const { data, error } = await (async () => {
      if (operation) {
        try {
          return await supabaseAdmin.rpc('admit_assistant_search_charge', { ...params, p_operation:operation,
            p_requirement_id:admission?.scope.p_requirement_id ?? null, p_session_id:admission?.scope.p_session_id ?? null,
            p_run_id:admission?.scope.p_run_id ?? null, p_generation:admission?.scope.p_generation ?? null });
        } catch {
          if (admission) return admission.stop(false);
          throw new AssistantExecutionBoundaryError('tool_billing_unconfirmed');
        }
      }
      if (!admission) return supabaseAdmin.rpc('deduct_credits', params);
      try { return await supabaseAdmin.rpc('deduct_requirement_tool_credits', params); }
      catch { return admission.stop(false); }
    })();
    // An exact duplicate is a settled ledger fact, not a billing outage or
    // permission to call the provider. Never infer a search result from it.
    if (operation && !error && data?.operation === operation && data.success === false &&
        data.admitted === false && data.state === 'already_debited') {
      return {success:false, alreadyDebited:true};
    }
    if (operation && (error || data?.operation !== operation ||
        !(data?.success === true && data.admitted === true || data?.success === false && data.admitted === false &&
          (data.state === 'requirement_budget_insufficient' || data.error === 'Insufficient credits')))) {
      if (admission) return admission.stop(false);
      throw new AssistantExecutionBoundaryError('tool_billing_unconfirmed');
    }
    if (admission && (error || data?.success !== true)) {
      if (!error && data?.success === false && data.state === 'requirement_budget_insufficient' && data.required === amount) {
        return admission.stop(true);
      }
      if (error || data?.success !== false || data.error !== 'Insufficient credits') return admission.stop(false);
    }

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
