import { supabaseAdmin } from '@/lib/database/supabase-client';
import { saveAgentProjectSession } from '@/lib/services/channels/agent-project-session';

/** Resolve under the authenticated site and actor, while this event owns preparation. */
export async function resolveGearInstance(siteId: string, userId: string, identity: string,
  name: string, saved: string | null, admitted: string | null) {
  if (admitted && saved && admitted !== saved) throw new Error('Gear instance binding changed');
  const candidate = admitted ?? saved;
  if (candidate) {
    const { data, error } = await supabaseAdmin.from('remote_instances').select('status')
      .eq('id', candidate).eq('site_id', siteId).eq('user_id', userId).maybeSingle();
    if (error) throw new Error('Gear instance lookup unavailable');
    if (data && data.status !== 'destroyed' && data.status !== 'deleted') return candidate;
    if (admitted) throw new Error('Admitted Gear instance unavailable');
  }
  const { data, error } = await supabaseAdmin.from('remote_instances').select('id')
    .eq('site_id', siteId).eq('user_id', userId).eq('name', name)
    .neq('status', 'destroyed').neq('status', 'deleted').order('created_at', { ascending: false }).limit(1);
  if (error) throw new Error('Gear instance lookup unavailable');
  let id = data?.[0]?.id;
  if (!id) {
    const created = await supabaseAdmin.from('remote_instances').insert({
      site_id: siteId, user_id: userId, name, instance_type: 'ubuntu', status: 'uninstantiated', created_by: userId,
    }).select('id').single();
    if (created.error || !created.data?.id) throw new Error('Gear instance creation not confirmed');
    id = created.data.id;
  }
  await saveAgentProjectSession(identity, userId, siteId, id);
  return id as string;
}
