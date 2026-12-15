import { supabaseAdmin } from '@/lib/database/supabase-client';
import { assertAutomationSendAllowed, AutomationSendSuppressed, automationSkippedResult, ownedOutreachReference } from '@/lib/services/channels/automation-send-guard';
import { createHash } from 'crypto';
import { createOutreachLedger, outreachLease, type OutreachLedger } from './redis-ledger';
import { agentEmailAddress, getOutreachPolicy, isOutreachActivity, isOutreachChannel, localDay, nextLocalDay, outreachTimezone, resolveOutreachActivity, selectedOutreachAccounts, type OutreachActivityKey } from './policy';
import { outreachTimingReason } from './timing';
import { prepareOutreachDelivery, type DeliveryContext, type PreparedDelivery } from './transport';
import { nextOutreachContactAt, summarizeOutreachHistory } from './history';
import { resolveOutreachRecipient } from './recipients';
import { loadOutreachConversations } from './recipient-repository';
import { invoiceMessageReason, loadInvoiceState, markInvoiceSent } from './invoice-state';
import { outreachDeliveryReference, type DeliveryVerification, type DeliveryVerifier } from '@/lib/messaging/delivery-verification';
import { outreachReceiptFingerprint } from './receipt';
import { verifyProviderDelivery } from '@/lib/messaging/provider-delivery-verifiers';

export interface OutreachResult { success: boolean; deferred?: boolean; reason?: string; attemptId?: string; receiptFingerprint?: string; messageId?: string; alreadySent?: boolean; retryAt?: string; channel?: string; recipient?: string; verification?: DeliveryVerification }
export interface Snapshot { message: any; conversation: any; lead: any; settings: any; conversations?: any[]; sale?: any; reminder?: any; site?: any; lastSentAt?: string | null; sentCount?: number }
export interface OutreachRepository {
  load(siteId: string, messageId: string): Promise<Snapshot | null>;
  history(siteId: string, leadId: string): Promise<any[]>;
  claim(message: any, marker: any): Promise<boolean>;
  mark(message: any, marker: any): Promise<void>;
  reservedCount(siteId: string, activity: OutreachActivityKey, day: string): Promise<number>;
  segmentBelongsToSite(siteId: string, segmentId: string): Promise<boolean>;
}

export const outreachRepository: OutreachRepository = {
  async segmentBelongsToSite(siteId, segmentId) {
    const { data, error } = await supabaseAdmin.from('segments').select('id').eq('id', segmentId).eq('site_id', siteId).maybeSingle();
    if (error) throw error;
    return !!data;
  },
  async load(siteId, messageId) {
    const { data: message, error } = await supabaseAdmin.from('messages').select('*').eq('id', messageId).maybeSingle();
    if (error) throw error;
    if (!message) return null;
    const { data: conversation, error: ce } = await supabaseAdmin.from('conversations').select('*')
      .eq('id', message.conversation_id).eq('site_id', siteId).maybeSingle();
    if (ce) throw ce;
    if (!conversation || !conversation.lead_id || (message.lead_id && message.lead_id !== conversation.lead_id)
      || (message.site_id && message.site_id !== siteId)) return null;
    const [{ data: lead, error: le }, { data: settings, error: se }] = await Promise.all([
      supabaseAdmin.from('leads').select('*').eq('id', conversation.lead_id).eq('site_id', siteId).maybeSingle(),
      supabaseAdmin.from('settings').select('channels,activities,business_hours').eq('site_id', siteId).maybeSingle(),
    ]);
    if (le || se) throw le || se;
    const invoice = resolveOutreachActivity(message.custom_data) === 'invoices_due'
      ? await loadInvoiceState(siteId, message.custom_data?.sale_id, message.custom_data?.invoice_reminder_id) : {};
    return lead ? { message, conversation, lead, settings, ...invoice,
      conversations: await loadOutreachConversations(siteId, lead.id) } : null;
  },
  async history(siteId, leadId) {
    const messages: any[] = [];
    // Explicit pagination avoids Supabase's implicit 1000-row truncation. Very
    // large histories fail closed instead of undercounting previous sends.
    const readPage = (afterId: string | null) => supabaseAdmin.rpc('outreach_history_page', {
      p_site_id: siteId, p_lead_id: leadId, p_after_id: afterId,
    }).order('id');
    let afterId: string | null = null;
    while (messages.length < 20000) {
      const { data, error } = await readPage(afterId);
      if (error) throw error;
      if (!Array.isArray(data)) throw new Error('Outreach history unavailable');
      messages.push(...data);
      if (data.length < 1000) return messages;
      afterId = data[data.length - 1].id;
    }
    throw new Error('Outreach history too large to safely evaluate');
  },
  async claim(message, marker) {
    let query = supabaseAdmin.from('messages').update({ custom_data: { ...(message.custom_data || {}), outreach_activity: marker.activity, outreach_delivery: marker } })
      .eq('id', message.id).eq('conversation_id', message.conversation_id);
    query = message.custom_data == null ? query.is('custom_data', null) : query.eq('custom_data', JSON.stringify(message.custom_data));
    const { data, error } = await query.select('id');
    if (error) throw error;
    return data?.length === 1;
  },
  async mark(message, marker) {
    // Do not overwrite workflow/provider metadata changed during dispatch.
    const { data: latest, error: readError } = await supabaseAdmin.from('messages').select('custom_data')
      .eq('id', message.id).eq('conversation_id', message.conversation_id).single();
    if (readError) throw readError;
    // Reconciliation verified a particular saved snapshot (including sender and
    // any receipt clues). Do not finalize a subsequently edited attempt.
    if (message.custom_data?.outreach_delivery?.state === 'dispatching'
      && JSON.stringify(latest.custom_data) !== JSON.stringify(message.custom_data)) throw new Error('Outreach evidence changed');
    if (latest.custom_data?.outreach_delivery?.state !== 'dispatching' || latest.custom_data?.outreach_delivery?.attempt_id !== marker.attempt_id
      || latest.custom_data?.status === 'unverified') throw new Error('Durable outreach ownership lost');
    const { data, error } = await supabaseAdmin.from('messages')
      .update({ custom_data: { ...(latest.custom_data || {}), outreach_delivery: { ...latest.custom_data.outreach_delivery, ...marker },
        ...(marker.state === 'sent' ? { ...(latest.custom_data?.voice_mode === 'agent_call' ? {} : { status: 'sent' }),
          provider_message_id: marker.provider_message_id, sent_at: marker.sent_at } : {}) } })
      .eq('id', message.id).eq('conversation_id', message.conversation_id)
      .eq('custom_data', JSON.stringify(latest.custom_data)).select('id');
    if (error || !data?.length) throw error || new Error('Durable outreach ownership lost');
    if (marker.state === 'sent' && message.custom_data?.outreach_activity === 'invoices_due') {
      const { data: conversation, error: ce } = await supabaseAdmin.from('conversations').select('site_id').eq('id', message.conversation_id).single();
      if (ce || !conversation) throw ce || new Error('Invoice conversation unavailable');
      await markInvoiceSent(conversation.site_id, message, marker.provider_message_id, marker.sent_at);
    }
  },
  async reservedCount(siteId, activity, day) {
    const { count, error } = await supabaseAdmin.from('messages')
      .select('id,conversations!inner(site_id)', { count: 'exact', head: true })
      .eq('conversations.site_id', siteId)
      .eq('custom_data->outreach_delivery->>activity', activity)
      .eq('custom_data->outreach_delivery->>local_day', day);
    if (error || count == null) throw error || new Error('Cannot verify durable cap');
    return count;
  },
};

/** No transport is invoked until both atomic Redis and durable DB guards pass. */
export function createOutreachDelivery(deps: {
  repository?: OutreachRepository; ledger?: OutreachLedger;
  prepare?: (ctx: DeliveryContext) => Promise<PreparedDelivery>; now?: () => Date;
  verify?: DeliveryVerifier;
} = {}) {
  const repo = deps.repository || outreachRepository;
  const ledger = deps.ledger || createOutreachLedger();
  const prepare = deps.prepare || prepareOutreachDelivery;
  const verify = deps.verify || verifyProviderDelivery;
  return async (siteId: string, messageId: string, verifyOnly = false): Promise<OutreachResult> => {
    const now = deps.now?.() || new Date();
    const defer = (reason: string, retryAt = new Date(now.getTime() + 3600000).toISOString()): OutreachResult => ({ success: false, deferred: true, reason, retryAt });
    const uncertain = () => defer('delivery_uncertain', new Date(now.getTime() + 86400000).toISOString());
    const unverified = (attemptId?: string, verification?: DeliveryVerification): OutreachResult => ({
      success: false, deferred: false, reason: 'delivery_unverified', ...(attemptId ? { attemptId } : {}), ...(verification ? { verification } : {}),
    });
    try {
      const snapshot = await repo.load(siteId, messageId);
      if (!snapshot) return { success: false, reason: 'message_not_found' };
      const { message, conversation, lead, settings } = snapshot;
      const data = message.custom_data || {};
      const oldMarker = data.outreach_delivery;
      const attemptId = typeof oldMarker?.attempt_id === 'string' ? oldMarker.attempt_id : undefined;
      if (data.status === 'unverified') return unverified(attemptId);
      const recordedLease = oldMarker && typeof oldMarker.attempt_id === 'string' && oldMarker.attempt_id
        && isOutreachActivity(oldMarker.activity) && /^\d{4}-\d{2}-\d{2}$/.test(oldMarker.local_day)
        ? outreachLease({ siteId, activity: oldMarker.activity, day: oldMarker.local_day, messageId, leadId: lead.id }, oldMarker.attempt_id)
        : undefined;
      // Already-sent is checked before current eligibility: this only finalizes
      // a lost successful response and never starts a new provider delivery.
      if (oldMarker?.state === 'sent' || (data.status === 'sent' && oldMarker?.state !== 'dispatching')) {
        if (data.outreach_activity === 'invoices_due' && oldMarker?.provider_message_id) {
          try { await markInvoiceSent(siteId, message, oldMarker.provider_message_id, oldMarker.sent_at); } catch { return uncertain(); }
        }
        return { success: true, alreadySent: true, messageId: oldMarker?.provider_message_id || data.provider_message_id || data.provider_call_id || data.delivery?.details?.message_id,
          ...(oldMarker?.recipient ? { recipient: oldMarker.recipient, channel: oldMarker.channel } : {}) };
      }
      if (oldMarker?.state === 'dispatching') {
        const age = now.getTime() - Date.parse(oldMarker.started_at);
        const retry = (verification?: DeliveryVerification) => ({ ...defer('delivery_uncertain',
          new Date(now.getTime() + (age < 60_000 ? 60_000 - age : 3600000)).toISOString()), attemptId, verification });
        // Give an in-flight provider request time to finish; never reclaim it.
        if (Number.isFinite(age) && age >= 0 && age < 60_000) return retry();
        // Never infer an attempt reference or the original sender from current settings.
        if (!recordedLease || message.role !== 'assistant' || !['accepted', 'sending'].includes(data.status)
          || !isOutreachChannel(oldMarker.channel) || typeof oldMarker.recipient !== 'string' || !oldMarker.recipient.trim()
          || typeof oldMarker.started_at !== 'string' || !Number.isFinite(age) || age < 0
          || oldMarker.reference !== outreachDeliveryReference(recordedLease.attemptId) || !oldMarker.sender) {
          return unverified(attemptId, { state: 'uncertain', reason: 'invalid_identity' });
        }
        const channels = settings?.channels;
        const connections = Array.isArray(channels?.connections) ? channels.connections.filter((c: any) =>
          c?.id === oldMarker.account_id && c.type === oldMarker.channel) : [];
        const provider = oldMarker.account_id === 'agent_email' && oldMarker.channel === 'email' ? 'agent_email'
          : connections.length === 1 ? 'zavu' : undefined;
        const sender = provider === 'agent_email' ? agentEmailAddress(channels?.agent_email) : connections[0]?.zavu_sender_id;
        if (!provider || oldMarker.channel === 'voice') return unverified(attemptId, { state: 'uncertain', reason: 'unsupported' });
        if (typeof sender !== 'string' || !sender || oldMarker.provider !== provider || oldMarker.sender !== sender) {
          return unverified(attemptId, { state: 'uncertain', reason: 'invalid_identity' });
        }
        let verification: DeliveryVerification;
        try {
          verification = await verify({ provider, sender, channel: oldMarker.channel, recipient: oldMarker.recipient,
            startedAt: oldMarker.started_at, reference: oldMarker.reference });
        } catch { verification = { state: 'uncertain', reason: 'lookup_failed' }; }
        // Absence, pending/failure and incomplete history never authorize a resend.
        if (verification.state !== 'sent') {
          if (age < 86400000 && (verification.state === 'not_found' || ['lookup_failed', 'pending'].includes(verification.reason))) return retry(verification);
          return unverified(attemptId, verification);
        }
        // A conflicting stored receipt must survive for review, not be replaced.
        if ([oldMarker.provider_message_id, data.provider_message_id].some(id => id && id !== verification.messageId)) {
          return unverified(attemptId, { state: 'uncertain', reason: 'unconfirmed' });
        }
        // The original attempt captured the lease. Finalization cannot release a newer attempt.
        try {
          await repo.mark(message, { ...oldMarker, state: 'sent', provider_message_id: verification.messageId, sent_at: verification.sentAt });
        } catch {
          // A fresh worker CAS will refuse to overwrite a concurrently finalized attempt.
          return age < 86400000 ? retry(verification) : unverified(attemptId, { state: 'uncertain', reason: 'persistence_failed' });
        }
        try { await ledger.sent(recordedLease, verification.messageId); } catch { /* The DB marker still prevents resends after Redis loss. */ }
        return { success: true, alreadySent: true, messageId: verification.messageId, channel: oldMarker.channel, recipient: oldMarker.recipient, verification };
      }
      if (message.role !== 'assistant' || !['accepted', 'sending'].includes(data.status)) return defer('message_not_approved');
      const receiptFingerprint = outreachReceiptFingerprint(data);
      if (receiptFingerprint) return { ...unverified(attemptId), ...(!Object.hasOwn(data, 'outreach_delivery') ? { receiptFingerprint } : {}) };
      if (Object.hasOwn(data, 'outreach_delivery') && oldMarker?.state !== 'blocked') return uncertain();
      if (verifyOnly) return defer('verification_evidence_changed');
      if (data.response_format === 'audio') return { success: false, reason: 'explicit_audio_unsupported' };
      // Reconciliation above is read-only at the provider, even for a snoozed thread.
      await assertAutomationSendAllowed({ site_id: siteId, message_id: messageId });
      const activity = resolveOutreachActivity(data);
      if (!activity) return defer('outreach_activity_required');
      const invoice = activity === 'invoices_due';
      if (invoice) {
        const reason = invoiceMessageReason(siteId, snapshot, now);
        if (reason) return defer(reason);
      }
      const policy = getOutreachPolicy(settings, activity);
      if (!policy) return defer('invalid_outreach_configuration');
      if (policy.status !== 'active') return defer('activity_inactive');
      const timingReason = outreachTimingReason(settings, activity, now);
      if (timingReason) return defer(timingReason);
      if (!invoice && !policy.all_segments && (!lead.segment_id || !policy.segment_ids.includes(lead.segment_id))) return defer('segment_not_selected');
      if (!invoice && !policy.all_segments && !await repo.segmentBelongsToSite(siteId, lead.segment_id)) return defer('segment_not_selected');
      if (!invoice && !['new', 'contacted', 'qualified'].includes(lead.status)) return defer('lead_ineligible');
      if (lead.metadata?.quarantined_cross_tenant || (!invoice && lead.assignee_id) || lead.unsubscribed
        || lead.metadata?.unsubscribed === true || lead.metadata?.do_not_contact === true) return defer('lead_ineligible');
      const timezone = outreachTimezone(settings);
      let day: ReturnType<typeof localDay>;
      try { day = localDay(now, timezone); } catch { return defer('invalid_timezone'); }
      if (activity !== 'leads_initial_cold_outreach' && !policy.weekdays.includes(day.weekday)) return defer('outside_weekdays', nextLocalDay(now, timezone).toISOString());
      const channel = data.channel || conversation.channel;
      if (!isOutreachChannel(channel)) return defer('unsupported_channel');
      if (conversation.channel && conversation.channel !== channel) return defer('channel_mismatch');
      const accounts = selectedOutreachAccounts(settings, policy, channel);
      const history = await repo.history(siteId, lead.id);
      const sticky = history.filter(m => m.custom_data?.outreach_delivery?.state === 'sent'
        && accounts.some(a => a.id === m.custom_data.outreach_delivery.account_id))
        .sort((a, b) => Date.parse(b.custom_data.outreach_delivery.sent_at || b.created_at)
          - Date.parse(a.custom_data.outreach_delivery.sent_at || a.created_at))[0]?.custom_data.outreach_delivery.account_id;
      const index = createHash('sha256').update(lead.id).digest().readUInt32BE(0) % accounts.length;
      const account = accounts.find(a => a.id === sticky) || accounts[index];
      if (!account) return defer('no_selected_account');
      const recipient = resolveOutreachRecipient({ siteId, lead, channel, conversations: snapshot.conversations || [conversation] });
      if (!recipient) return defer(channel === 'voice' ? 'voice_recipient_ineligible' : 'invalid_recipient');
      const historyReason = (history: any[], at: Date) => {
        const h = summarizeOutreachHistory(history.filter(m => m.id !== message.id));
        if (h.uncertain) return 'delivery_uncertain';
        if (invoice) return undefined;
        if ((activity === 'leads_initial_cold_outreach') === h.hasInbound) return 'audience_mismatch';
        if (h.unanswered >= policy.max_unanswered_messages) return 'unanswered_limit';
        if (at.getTime() < nextOutreachContactAt(h, policy.cooldown_mode, policy.cooldown_period_days)) return 'cooldown';
        return undefined;
      };
      const eligibility = historyReason(history, now);
      if (eligibility) return defer(eligibility, eligibility === 'cooldown'
        ? new Date(nextOutreachContactAt(summarizeOutreachHistory(history.filter(m => m.id !== message.id)), policy.cooldown_mode, policy.cooldown_period_days)).toISOString()
        : undefined);
      const prepared = await prepare({ siteId, message, conversation, lead, account, conversations: snapshot.conversations });
      if ('reason' in prepared) return defer(prepared.reason);
      // Preparation may cross midnight; never dispatch against yesterday's cap.
      const dispatchNow = deps.now?.() || new Date();
      if (localDay(dispatchNow, timezone).day !== day.day) return defer('local_day_changed', dispatchNow.toISOString());
      // Preparation can be slow and preferences may have changed since the first read.
      const current = await repo.load(siteId, messageId);
      if (!current) return defer('message_changed');
      const invoiceCurrentReason = (state: Snapshot, at: Date) => {
        const reason = invoiceMessageReason(siteId, state, at);
        if (reason) return reason;
        const currentPolicy = getOutreachPolicy(state.settings, activity);
        const currentAccount = currentPolicy && selectedOutreachAccounts(state.settings, currentPolicy, channel).find(a => a.id === account.id);
        const currentRecipient = resolveOutreachRecipient({ siteId, lead: state.lead, channel, conversations: state.conversations || [state.conversation] });
        if (!currentAccount || JSON.stringify(currentAccount) !== JSON.stringify(account)) return 'selected_account_changed';
        if (currentRecipient?.recipient !== recipient.recipient) return 'recipient_changed';
        if (state.message.content !== message.content || JSON.stringify(state.message.custom_data) !== JSON.stringify(message.custom_data)
          || state.conversation.id !== conversation.id || state.conversation.channel !== conversation.channel) return 'message_changed';
        if (currentPolicy!.daily_message_limit !== policy.daily_message_limit) return 'configuration_changed';
      };
      if (invoice) {
        const reason = invoiceCurrentReason(current, dispatchNow);
        if (reason) return defer(reason);
      }
      const currentTimingReason = outreachTimingReason(current.settings, activity, dispatchNow);
      if (currentTimingReason) return defer(currentTimingReason);
      if (outreachTimezone(current.settings) !== timezone) return defer('timezone_changed');
      const baseline = await repo.reservedCount(siteId, activity, day.day);
      const reservation = await ledger.reserve({ siteId, activity, day: day.day, messageId, leadId: lead.id, limit: policy.daily_message_limit, baseline });
      if (reservation.state === 'sent') return { success: true, alreadySent: true, messageId: reservation.messageId };
      if (reservation.state === 'limited') return defer('daily_limit', nextLocalDay(now, timezone).toISOString());
      if (reservation.state === 'uncertain' || reservation.state === 'busy') return uncertain();
      if (reservation.state !== 'reserved') return defer('limiter_unavailable');
      const { lease } = reservation;
      const reference = outreachDeliveryReference(lease.attemptId);
      const sender = account.provider === 'zavu' ? account.config.zavu_sender_id
        : account.provider === 'agent_email' ? agentEmailAddress(account.config) : undefined;
      const marker = { state: 'dispatching', attempt_id: lease.attemptId, activity, account_id: account.id, channel, recipient: recipient.recipient,
        provider: account.provider, ...(sender ? { sender, reference } : {}),
        local_day: day.day, timezone, started_at: dispatchNow.toISOString() };
      const ambiguousDispatch = () => sender && channel !== 'voice'
        ? { ...defer('delivery_uncertain', new Date(dispatchNow.getTime() + 60_000).toISOString()), attemptId: lease.attemptId }
        : unverified(lease.attemptId, { state: 'uncertain', reason: 'unsupported' });
      // A DB write with an unknown result is itself treated conservatively.
      if (!await repo.claim(message, marker)) {
        await ledger.release(lease);
        return defer('message_changed');
      }
      // Monotonic durable reservation count is a second guard against Redis
      // restart/eviction. Blocked reservations deliberately consume capacity.
      const durableCount = await repo.reservedCount(siteId, activity, day.day);
      const postClaimReason = historyReason(await repo.history(siteId, lead.id), deps.now?.() || new Date());
      if (durableCount > policy.daily_message_limit || postClaimReason) {
        const reason = postClaimReason || 'daily_limit';
        await repo.mark(message, { ...marker, state: 'blocked', reason });
        await ledger.release(lease);
        return defer(reason, nextLocalDay(now, timezone).toISOString());
      }
      try {
        const actualDispatchTime = deps.now?.() || new Date();
        if (localDay(actualDispatchTime, timezone).day !== day.day) {
          await repo.mark(message, { ...marker, state: 'blocked', reason: 'local_day_changed' });
          await ledger.release(lease);
          return defer('local_day_changed', actualDispatchTime.toISOString());
        }
        const finalTimingReason = outreachTimingReason(current.settings, activity, actualDispatchTime);
        if (finalTimingReason) {
          await repo.mark(message, { ...marker, state: 'blocked', reason: finalTimingReason });
          await ledger.release(lease);
          return defer(finalTimingReason);
        }
        // A queued collection message is sale-bound even when called through
        // sendOutreachMessage. Re-read immediately before its provider closure.
        if (invoice) {
          const final = await repo.load(siteId, messageId);
          const finalNow = deps.now?.() || new Date();
          const finalDayChanged = localDay(finalNow, timezone).day !== day.day;
          const finalData = { ...final?.message.custom_data };
          // Ignore only our own freshly claimed marker while comparing the
          // original approved content. Unknown ownership still fails closed.
          if (finalData.outreach_delivery?.attempt_id !== lease.attemptId) return uncertain();
          if (Object.prototype.hasOwnProperty.call(message.custom_data, 'outreach_delivery')) finalData.outreach_delivery = message.custom_data.outreach_delivery;
          else delete finalData.outreach_delivery;
          const reason = final ? invoiceCurrentReason({ ...final, message: { ...final.message,
            custom_data: finalData } }, finalNow) : 'message_changed';
          if (reason || finalDayChanged) {
            const blockedReason = reason || 'local_day_changed';
            await repo.mark(message, { ...marker, state: 'blocked', reason: blockedReason });
            await ledger.release(lease);
            return defer(blockedReason);
          }
        }
        await assertAutomationSendAllowed({ site_id: siteId, message_id: messageId, [ownedOutreachReference]: reference,
          conversation_id: message.conversation_id, message: message.content });
        const sent = await prepared.send(reference);
        if (!sent.success || !sent.messageId) {
          if (typeof sent.messageId === 'string' && sent.messageId) {
            await repo.mark(message, { ...marker, provider_message_id: sent.messageId });
          }
          return ambiguousDispatch();
        }
        const finalMarker = { ...marker, state: 'sent', provider_message_id: sent.messageId, sent_at: new Date().toISOString() };
        // Either durable success marker is sufficient to prevent retries. If DB
        // persistence fails, retain Redis sent/dispatching and report success.
        try { await repo.mark(message, finalMarker); } catch (error) { console.error('[Outreach] Could not persist sent marker', error); }
        try { await ledger.sent(lease, sent.messageId); } catch (error) { console.error('[Outreach] Could not finalize Redis lease', error); }
        return { success: true, messageId: sent.messageId, channel, recipient: recipient.recipient };
      } catch (error) {
        if (error instanceof AutomationSendSuppressed) {
          await ledger.release(lease);
          return automationSkippedResult(error);
        }
        return ambiguousDispatch();
      }
    } catch (error) {
      if (error instanceof AutomationSendSuppressed) return automationSkippedResult(error);
      console.error('[Outreach] Delivery guard failed', error);
      return defer('delivery_guard_unavailable');
    }
  };
}