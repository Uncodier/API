import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';

const mockFrom = jest.fn<(table: string) => unknown>();
// The API's default Jest runner uses ESM; the focused assistant runner uses CJS.
const mockModule = typeof require === 'undefined' ? jest.unstable_mockModule : jest.doMock;
mockModule('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: mockFrom } }));
mockModule('../assistant-tools', () => ({ getAssistantToolDefinitions() {}, getAssistantTools() {}, getInstanceAssistantTools() {} }));
mockModule('@/lib/agentbase', () => ({ ProcessorInitializer: class {} }));
mockModule('@/lib/services/agent-memory-tools-service', () => ({ getContextMemories: () => '' }));
mockModule('@/lib/timezone', () => ({ resolveClientTimezone: () => 'UTC', buildDateContextSection: () => '' }));
mockModule('@/lib/agentbase/services/agent/AgentCacheService', () => ({ AgentCacheService: class {} }));
mockModule('@/lib/agentbase/adapters/CommandService', () => ({ CommandService: class {} }));
mockModule('@/lib/agentbase/adapters/CommandUpdateService', () => ({ CommandUpdateService: class {} }));
mockModule('@/lib/agentbase/services/command/CommandCache', () => ({ CommandCache: class {} }));
mockModule('@/lib/services/campaign-prompt-cache', () => ({ getCampaignPromptProjection: () => [] }));

const siteId = randomUUID();
const files = Array.from({ length: 7 }, () => `${randomUUID()}.webp`);
const origin = 'https://project.example.test';
const oldEnv = process.env;

beforeEach(() => {
  process.env = { ...oldEnv, NEXT_PUBLIC_SUPABASE_URL: `${origin}/`, SUPABASE_URL: 'https://other.example.test' };
  jest.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('No network access in background assembly'); });
});
afterEach(() => { process.env = oldEnv; jest.restoreAllMocks(); });

// Exercise the real agent lookup, AgentService queries, DataFetcher and BackgroundBuilder.
// Return only selected columns from rows matching the actual equality filters.
function database(settings: Record<string, unknown>, site: Record<string, unknown> | null) {
  const rows: Record<string, Record<string, unknown> | null> = {
    agents: { id: 'robot', name: 'Growth Robot', role: 'Growth Robot', user_id: 'owner', site_id: siteId, status: 'active' },
    settings: { site_id: siteId, ...settings }, sites: site, copywriting: null,
  };
  mockFrom.mockImplementation((table: string) => {
    if (!(table in rows)) throw new Error('Unexpected table');
    let row = rows[table];
    let select = '';
    const query = {
      select: (columns: string) => { select = columns; return query; },
      eq: (key: string, value: unknown) => { if (row?.[key] !== value) row = null; return query; },
      single: () => ({ data: !row || select === '*' ? row : Object.fromEntries(select.split(',').map(key => [key.trim(), row![key.trim()]])), error: null }),
      order: () => table === 'copywriting' ? { data: [], error: null } : query,
      limit: () => ({ data: row ? [query.single().data] : [], error: null }),
    };
    return query;
  });
}

it('passes the DB settings projection through the live robot loader: logo, icon and up to four artwork slots', async () => {
  const [logo, icon, ...artwork] = files;
  database({ branding: JSON.stringify({ primary_font: 'Inter', visual_references: { logo, icon, artwork } }) }, null);
  const { loadAssistantAgentContext } = await import('../utils');
  const result = await loadAssistantAgentContext(siteId, 'user', 'instance');
  expect(result.agentId).toBe('robot');
  expect(result.background).toContain('Primary Font: Inter');
  expect(result.background.split('\n').filter(line => line.includes('/brand-references/'))).toEqual(
    ['Logo', 'Icon', 'Artwork 1', 'Artwork 2', 'Artwork 3', 'Artwork 4'].map((label, i) =>
      `${label}: ${origin}/storage/v1/object/public/assets/brand-references/${siteId}/${files[i]}`));
  expect(result.background).not.toContain(files[6]);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});
