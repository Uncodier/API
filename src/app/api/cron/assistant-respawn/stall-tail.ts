import { supabaseAdmin } from '@/lib/database/supabase-client';
import type { StallLogRow } from '@/lib/services/robot-instance/assistant-respawn-policy';

export async function readStallTail(instanceId: string, logTypes: string[], inFlight: boolean) {
  const { data, error } = await supabaseAdmin.from('instance_logs')
    .select('id,log_type,created_at,source:details->>source,last_activity_at:details->>last_activity_at')
    .eq('instance_id', instanceId).in('log_type', logTypes)
    .order('created_at', { ascending: false }).limit(10);
  if (error || !data?.length) return null;

  const logs: StallLogRow[] = data.map(row => ({ log_type: row.log_type, created_at: row.created_at,
    details: { source: row.source ?? undefined, last_activity_at: row.last_activity_at ?? undefined } }));
  const latest = data.findIndex(row => row.log_type !== 'infrastructure');
  if (!inFlight && data[latest]?.log_type === 'agent_action') {
    // Policy only needs message.trim() presence, never the response body. Match
    // the ECMAScript whitespace set rather than a locale-dependent SQL class.
    const nonblank = '[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]';
    const probe = await supabaseAdmin.from('instance_logs').select('id')
      .eq('instance_id', instanceId).eq('id', data[latest].id).regexMatch('message', nonblank).maybeSingle();
    if (probe.error) return null;
    if (probe.data) logs[latest].message = 'nonblank';
  }
  return logs;
}
