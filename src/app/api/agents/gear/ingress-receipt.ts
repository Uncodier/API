import { createHash, randomUUID } from 'node:crypto';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { WhatsAppMediaState } from './whatsapp/webhook/inbound-action';

type PreparedMedia = { message: string; media: WhatsAppMediaState };
const table = 'gear_ingress_receipts';
const conflict = () => Object.assign(new Error('Gear message requires reconciliation'), { code: 'GEAR_CONFLICT' });

/** Called only with authenticated provider input; identity also binds actor and payload. */
export async function claimGearIngress(actionId: string, identity: unknown[]) {
  const binding = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const owner = randomUUID();
  async function release() {
    const { error } = await supabaseAdmin.from(table).update({ owner: null }).eq('action_id', actionId)
      .eq('owner', owner).eq('phase', 'preparing');
    if (error) throw new Error('Gear preparation release not confirmed');
  }
  let prior: { media_started?: boolean; prepared_media?: PreparedMedia; site_id?: string; instance_id?: string } = {};
  try {
    const inserted = await supabaseAdmin.from(table).insert({ action_id: actionId, binding, owner, phase: 'preparing' });
    if (inserted.error) {
      if (inserted.error.code !== '23505') throw new Error('Gear receipt unavailable');
      const { data, error } = await supabaseAdmin.from(table).select('phase,binding,owner').eq('action_id', actionId).single();
      if (error) throw new Error('Gear receipt unavailable');
      if (data.binding !== binding) throw conflict();
      if (data.phase === 'completed') return null;
      if (data.phase !== 'preparing') throw conflict();
      // No takeover by timeout: an old process could still be performing I/O.
      const claimed = await supabaseAdmin.from(table).update({ owner }).eq('action_id', actionId)
        .eq('binding', binding).eq('phase', 'preparing').is('owner', null)
        .select('site_id,instance_id,media_started,prepared_media').maybeSingle();
      if (claimed.error) throw new Error('Gear claim unavailable');
      if (!claimed.data) throw Object.assign(new Error('Gear preparation busy'), { code: 'GEAR_BUSY' });
      prior = claimed.data;
    }
  } catch (error) {
    // An insert or reclaim can commit even when its acknowledgement is lost.
    await release();
    throw error;
  }
  let dispatchAttempted = false;
  async function update(patch: Record<string, unknown>, phase = 'preparing') {
    const { data, error } = await supabaseAdmin.from(table).update(patch).eq('action_id', actionId)
      .eq('owner', owner).eq('phase', phase).select('action_id').maybeSingle();
    if (error || data?.action_id !== actionId) throw new Error('Gear receipt transition not confirmed');
  }
  return {
    admittedInstance: prior.instance_id ?? null,
    async bindSite(siteId: string | null, instanceId: string | null) {
      if ((prior.site_id && prior.site_id !== siteId) || (prior.instance_id && instanceId && prior.instance_id !== instanceId)) throw conflict();
      await update({ site_id: siteId });
    },
    async admit(p: { instanceId: string; siteId: string; userId: string; message: string; details: Record<string, unknown> }) {
      const { data, error } = await supabaseAdmin.rpc('admit_gear_ingress_action', {
        p_id: actionId, p_owner: owner, p_instance: p.instanceId, p_site: p.siteId,
        p_user: p.userId, p_message: p.message, p_details: p.details,
      });
      if (error?.code === '23505') throw conflict();
      if (error || data !== actionId) throw new Error('Gear action admission not confirmed');
      return { id: actionId };
    },
    async media(prepare: () => Promise<PreparedMedia>, unavailable: () => PreparedMedia) {
      if (prior.prepared_media) return prior.prepared_media;
      // An earlier owner returned without confirming a media checkpoint. Do not
      // repeat the effect or invent a usable asset; keep the turn retriable.
      if (prior.media_started) return unavailable();
      await update({ media_started: true });
      const result = await prepare();
      await update({ prepared_media: result });
      return result;
    },
    async dispatch(start: () => Promise<unknown>) {
      if (dispatchAttempted) throw conflict();
      dispatchAttempted = true;
      try {
        await update({ phase: 'dispatching' });
      } catch (error) {
        // Sole rollback path: this attempt has NOT called start. Match its unique
        // token, never an incumbent's token or client-visible message details.
        const reverted = await supabaseAdmin.from(table).update({ phase: 'preparing', owner: null })
          .eq('action_id', actionId).eq('owner', owner).eq('phase', 'dispatching');
        if (reverted.error) throw new Error('Gear dispatch fence requires reconciliation');
        throw error;
      }
      await start(); // An exception is ambiguous; never transition back to preparing.
      await update({ phase: 'completed', owner: null, prepared_media: null }, 'dispatching');
    },
    completeWithoutStart: () => update({ phase: 'completed', owner: null, prepared_media: null }),
    release,
  };
}
export type GearIngress = NonNullable<Awaited<ReturnType<typeof claimGearIngress>>>;
