import { jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { loadRuntimeModule } from '@/lib/custom-automation/test-helpers/load-runtime-module';

const site = randomUUID();
const refs = { logo: `${randomUUID()}.webp` };
const stored = { primary_font: 'Inter', visual_references: refs };
const version = '2026-01-01T00:00:00Z';

function fixture(snapshot: Record<string, unknown> | null, conflict = false) {
  const query = {
    select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), is: jest.fn().mockReturnThis(),
    update: jest.fn().mockReturnThis(), insert: jest.fn().mockReturnThis(),
    single: jest.fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ data: snapshot, error: null })
      .mockResolvedValueOnce(conflict ? { data: null, error: { code: 'PGRST116' } } : { data: { id: 'row' }, error: null }),
  };
  const refresh = jest.fn();
  const { siteSettingsCore } = loadRuntimeModule<typeof import('../core')>('src/app/api/agents/tools/updateSiteSettings/core.ts', {
    '@/lib/database/supabase-client': { supabaseAdmin: { from: () => query } },
    '@/lib/services/site-configuration-cache': { refreshSiteConfigurationCaches: refresh },
    '@/lib/services/redis-json-cache': { deleteRedisKeys: () => {} },
    '@/lib/services/zavu/voice-sync': { trySyncConnectedCustomerSupportVoiceAgent: () => {} },
  });
  return { query, refresh, update: (branding: unknown) => siteSettingsCore(site, { action: 'update', branding }) };
}

it.each([{}, { visual_references: {} }, { visual_references: { logo: `${randomUUID()}.webp` } }])(
  'retains the stored refs when agent text edits omit or echo stale references: %j', async stale => {
    const { query, update } = fixture({ id: 'row', branding: stored, updated_at: version });
    expect((await update({ brand_values: 'Care', ...stale })).success).toBe(true);
    expect(query.select).toHaveBeenCalledWith('id, branding, updated_at');
    expect(query.update).toHaveBeenCalledWith({ branding: { ...stored, brand_values: 'Care' } });
    expect(query.eq).toHaveBeenCalledWith('site_id', site);
    expect(query.eq).toHaveBeenCalledWith('updated_at', version);
  });

it('fails a racing update rather than retrying an unconditional write or refreshing a stale snapshot', async () => {
  const { query, update, refresh } = fixture({ id: 'row', branding: JSON.stringify(stored), updated_at: null }, true);
  expect(await update({ brand_values: 'Care' })).toMatchObject({ success: false, updated: false, message: expect.stringContaining('Read them again') });
  expect(query.is).toHaveBeenCalledWith('updated_at', null);
  expect(query.update).toHaveBeenCalledWith({ branding: { ...stored, brand_values: 'Care' } });
  expect(query.update).toHaveBeenCalledTimes(1);
  expect(refresh).not.toHaveBeenCalled();
});

it('never seeds agent-supplied references on insert', async () => {
  const { query, update } = fixture(null);
  expect((await update({ visual_references: refs, brand_values: 'Care' })).success).toBe(true);
  expect(query.insert).toHaveBeenCalledWith({ site_id: site, branding: { brand_values: 'Care' } });
});

it.each([null, [], 'invalid', { visual_references: refs }])('rejects a non-text branding edit: %j', async input => {
  const { query, update } = fixture({ id: 'row', branding: stored, updated_at: version });
  expect((await update(input)).success).toBe(false);
  expect(query.update).not.toHaveBeenCalled();
  expect(query.insert).not.toHaveBeenCalled();
});
