import { randomUUID } from 'node:crypto';
import * as screens from '@/app/api/agents/tools/router/screen-access';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { catalog } from './helpers/assistant-tool-catalog';
import { turn, siteId } from './assistant-turn-fixture';

jest.mock('@vercel/sandbox', () => ({ Sandbox: {} }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: { from: jest.fn(), rpc: jest.fn() } }));

const actor = randomUUID(), owner = randomUUID();
const lookup = jest.fn(async () => ({ ok: true }));
let blocked: boolean;

beforeEach(() => {
  jest.clearAllMocks();
  blocked = true;
  jest.mocked(supabaseAdmin.rpc).mockImplementation(() => ({ abortSignal: async () => ({ data: true }) }) as never);
  jest.mocked(supabaseAdmin.from).mockImplementation(table => {
    const data = table === 'sites' ? { user_id: owner } : table === 'site_members'
      ? { role: 'collaborator', blocked_screens: blocked ? ['skills'] : [] } : null;
    const query = { select: () => query, eq: () => query, abortSignal: () => query, maybeSingle: async () => ({ data }) };
    return query as never;
  });
});

// Run the real turn, catalog, routing and screen guards; no model, skill or DB I/O.
async function ask(access = screens) {
  const { run, context, getTools, executor } = turn();
  const tool = (name: string) => ({ name, execute: lookup, description: name, parameters: { type: 'object', properties: {} } });
  const factory = catalog(undefined, {
    '@/app/api/agents/tools/sandbox/skill-lookup-tool': { skillLookupTool: () => tool('skill_lookup') },
    '@/app/api/agents/tools/sandbox/external-skill-lookup-tool': { externalSkillLookupTool: () => tool('external_skill_lookup') },
    '@/app/api/agents/tools/router/screen-access': access,
  }, screens);
  getTools.mockImplementation(factory.getInstanceAssistantTools);
  Object.assign(context, { instanceNodeId: undefined, callerSource: 'interactive', executionMode: 'direct' });
  context.executionOptions.user_id = actor;
  await run(context, []);
  const { custom_tools, system_prompt } = executor.mock.calls[0][2];
  const tools = new Map<string, any>(custom_tools.map((t: any) => [t.name, t]));
  return { tools, prompt: system_prompt };
}

it('keeps Ask usable without either skill tool for a blocked collaborator', async () => {
  const { tools, prompt } = await ask();
  expect(supabaseAdmin.rpc).toHaveBeenCalledWith('site_user_has_effective_access', { p_site_id: siteId, p_user_id: actor });
  expect(tools.has('skill_lookup')).toBe(false);
  expect(tools.has('external_skill_lookup')).toBe(false);
  expect(tools.get('tools').description).not.toContain('skill_lookup');
  expect(prompt).toContain('Continue with permitted tools');
  expect(lookup).not.toHaveBeenCalled();
});

it('omits lookups rather than pausing ordinary Ask if access cannot be verified', async () => {
  const { tools, prompt } = await ask({ ...screens, loadToolScreenAccess: async () => { throw new screens.ToolScreenAccessUnavailable(); } });
  expect(tools.has('skill_lookup')).toBe(false);
  expect(tools.has('external_skill_lookup')).toBe(false);
  expect(prompt).toContain('SKILL ACCESS:');
});

it('keeps authorized skills, rechecks at execution and returns a safe refusal on revocation', async () => {
  blocked = false;
  const { tools, prompt } = await ask();
  expect(prompt).not.toContain('SKILL ACCESS:');
  await expect(tools.get('skill_lookup').execute({ action: 'search', query: 'catalog' })).resolves.toEqual({ ok: true });
  blocked = true;
  for (const name of ['skill_lookup', 'external_skill_lookup']) {
    await expect(tools.get(name).execute({ action: 'search', query: 'catalog' })).resolves.toMatchObject({
      success: false, executed: false, code: 'TOOL_SCREEN_ACCESS_DENIED', error: { effectStarted: false },
    });
  }
  expect(lookup).toHaveBeenCalledTimes(1);
});

it('does not mask errors thrown by a dispatched tool even if they resemble a screen denial', async () => {
  blocked = false;
  const { tools } = await ask();
  const error = new screens.ToolScreenAccessDenied();
  lookup.mockRejectedValueOnce(error);
  await expect(tools.get('external_skill_lookup').execute({ action: 'import' })).rejects.toBe(error);
});