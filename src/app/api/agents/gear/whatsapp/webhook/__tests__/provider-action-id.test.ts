import { describe, expect, it } from '@jest/globals';
import { gearProviderActionId } from '../provider-action-id';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';
import { isIndependentGearAction } from '@/lib/services/robot-instance/gear-action-policy';

describe('Gear provider admission identity', () => {
  it('is deterministic, UUID-shaped, and namespaced by channel and exact opaque event', async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, async () => gearProviderActionId('email', '<event@example.invalid>')));
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ids[0]).not.toBe(gearProviderActionId('whatsapp', '<event@example.invalid>'));
    expect(ids[0]).not.toBe(gearProviderActionId('email', '<other@example.invalid>'));
  });

  it('uses the existing insertion primary key to reject parallel and cross-session duplicates without reusing incumbents', async () => {
    const rows = new Map<string, any>();
    const logs = loadRuntimeModule<typeof import('@/app/api/robots/instance/assistant/user-message-log')>(
      'src/app/api/robots/instance/assistant/user-message-log.ts', {
        '@/lib/database/supabase-client': { supabaseAdmin: { from: () => {
          let row: any;
          const query = {
            insert: (value: any) => { row = value; return query; }, select: () => query,
            single: async () => {
              if (rows.has(row.id)) return { data: null, error: { code: '23505' } };
              rows.set(row.id, row);
              return { data: { id: row.id }, error: null };
            },
          };
          return query;
        } } },
        '@/lib/services/robot-instance/assistant-failure-policy': {},
        '@/app/api/cron/shared/runtime-log-context': {},
        '@/lib/services/robot-instance/gear-action-policy': { isIndependentGearAction },
      },
    );
    const params = { actionId: gearProviderActionId('whatsapp', 'event'), instanceId: 'instance', siteId: 'site',
      userId: 'user', message: 'Identical text', details: { gear_independent_turn: true } };
    const attempts = await Promise.allSettled([logs.insertUserActionLog(params), logs.insertUserActionLog(params)]);
    expect(attempts.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    await expect(logs.insertUserActionLog({ ...params, siteId: 'other-site', instanceId: 'other-instance' }))
      .rejects.toMatchObject({ code: '23505' });
    expect(rows.size).toBe(1);
    expect(rows.get(params.actionId).site_id).toBe('site');
    await logs.insertUserActionLog({ ...params, actionId: gearProviderActionId('whatsapp', 'other-event') });
    expect(rows.size).toBe(2);
  });
});