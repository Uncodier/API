import * as crypto from 'node:crypto';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';

/** Run real receipt/instance helpers with atomic in-memory database operations. */
export function ingressFixture(db: any, insert: (p: any) => Promise<any>, session: any = {}, afterWrite?: (patch: any) => void) {
  const rows = new Map<string, any>();
  const logs = new Map<string, string>();
  const admin = {
    from(table: string) {
      if (table !== 'gear_ingress_receipts') throw Error('Unexpected receipt table');
      const conditions: Array<(r: any) => boolean> = [];
      let patch: any;
      let newRow: any;
      const q: any = {};
      q.select = q.single = q.maybeSingle = () => q;
      q.eq = q.is = (key: string, value: any) => { conditions.push(r => r[key] === value); return q; };
      q.insert = (r: any) => { newRow = r; return q; };
      q.update = (p: any) => { patch = p; return q; };
      q.then = (ok: any, fail: any) => Promise.resolve().then(() => {
        if (newRow) {
          if (rows.has(newRow.action_id)) return { error: { code: '23505' } };
          rows.set(newRow.action_id, { ...newRow });
          return { error: null };
        }
        const r = [...rows.values()].find(r => conditions.every(c => c(r)));
        if (r && patch) { Object.assign(r, patch); afterWrite?.(patch); }
        return { data: r ? structuredClone(r) : null, error: null };
      }).then(ok, fail);
      return q;
    },
    async rpc(name: string, p: any) {
      const r = rows.get(p.p_id);
      if (name !== 'admit_gear_ingress_action' || r.owner !== p.p_owner || r.phase !== 'preparing' || r.site_id !== p.p_site) throw Error('Invalid admission');
      if (logs.has(p.p_id) && r.instance_id !== p.p_instance) throw Error('Instance changed');
      if (!logs.has(p.p_id)) {
        const result = await insert({ actionId: p.p_id, instanceId: p.p_instance, siteId: p.p_site,
          userId: p.p_user, message: p.p_message, details: p.p_details });
        logs.set(p.p_id, result.id);
        r.instance_id = p.p_instance;
      }
      return { data: logs.get(p.p_id), error: null };
    },
  };
  const receipt = loadRuntimeModule('src/app/api/agents/gear/ingress-receipt.ts', {
    'node:crypto': crypto, '@/lib/database/supabase-client': { supabaseAdmin: admin },
  });
  const instance = loadRuntimeModule('src/app/api/agents/gear/ingress-instance.ts', {
    '@/lib/database/supabase-client': { supabaseAdmin: db }, '@/lib/services/channels/agent-project-session': session,
  });
  return { '../../ingress-receipt': receipt, '../ingress-receipt': receipt,
    '../../ingress-instance': instance, '../ingress-instance': instance, '@/lib/services/channels/agent-project-session': session };
}
