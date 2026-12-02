import { createClient } from '@supabase/supabase-js';
import { POST } from '../route';
import { commandService, waitForCommandCompletion } from '../command-helpers-1';

jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn() }));
jest.mock('@/lib/services/ai/command-http-routing', () => ({
  withAuthorizedCommandRequest: (request: Request, handler: (request: Request) => Promise<Response>) => handler(request),
}));
jest.mock('@/lib/helpers/content-context-helper', () => ({}));
jest.mock('@/lib/agentbase', () => ({ CommandFactory: { createCommand: jest.fn((command) => command) } }));
jest.mock('../command-helpers-1', () => ({
  isValidUUID: () => true, findContentCreatorAgent: jest.fn(), getCommandDbUuid: jest.fn(),
  commandService: { submitCommand: jest.fn() }, waitForCommandCompletion: jest.fn(),
}));

const id = '00000000-0000-4000-8000-000000000001';
const siteId = '00000000-0000-4000-8000-000000000002';
const userId = '00000000-0000-4000-8000-000000000003';
const commandId = '00000000-0000-4000-8000-000000000004';
const previous = '2026-12-02T00:00:00.000Z';
const row = { id, site_id: siteId, title: 'Original title', description: 'Original description', text: 'Original copy',
  instructions: 'Team notes', updated_at: previous, command_id: null, type: 'blog_post' };
const edited = { title: 'New title', description: 'New description', text: 'New copy' };

beforeEach(() => jest.clearAllMocks());

function setup({ canUpdate = true, hasRow = true, saved = true, results = [{ content: edited }] as unknown[] } = {}) {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://test.invalid';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'offline-test-value';
  const read = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(),
    maybeSingle: jest.fn().mockResolvedValue({ data: hasRow ? row : null, error: null }) };
  const write = { select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(), is: jest.fn().mockReturnThis(),
    maybeSingle: jest.fn().mockResolvedValue({ data: saved ? { id } : null, error: null }) };
  const update = jest.fn().mockReturnValue(write);
  jest.mocked(createClient).mockReturnValue({
    from: jest.fn().mockReturnValue({ ...read, update }),
    rpc: jest.fn(async (name) => ({ data: name === 'user_can' && canUpdate, error: null })),
    auth: { getUser: jest.fn().mockResolvedValue({ data: { user: { id: userId, role: 'authenticated', is_anonymous: false } } }) },
  } as unknown as ReturnType<typeof createClient>);
  jest.mocked(waitForCommandCompletion).mockResolvedValue({ completed: true, dbUuid: commandId, command: { status: 'completed', results } });
  const request = new Request('https://test.invalid/', { method: 'POST', headers: { Authorization: 'Bearer test-session' },
    body: JSON.stringify({ siteId, contentId: id, userId }) });
  return { request, read, update, write };
}

it('saves rewritten copy and the original/revision history in one scoped update', async () => {
  const { request, read, update, write } = setup();
  const result = await POST(request);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ success: true, data: { saved_to_database: true, edited_content: edited } });
  expect(read.eq.mock.calls).toEqual([['id', id], ['site_id', siteId]]);
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ ...edited, command_id: commandId,
    instructions: expect.stringMatching(/^Team notes[\s\S]*Original copy[\s\S]*Version 1[\s\S]*New copy$/) }));
  expect(write.eq.mock.calls).toContainEqual(['updated_at', previous]);
  expect(write.is).toHaveBeenCalledWith('command_id', null);
});

it('does not report success if a competing write wins', async () => {
  expect((await POST(setup({ saved: false }).request)).status).toBe(409);
});

it.each([[{ canUpdate: false }, 403], [{ hasRow: false }, 404]])('rejects unavailable or unauthorized documents', async (options, status) => {
  const { request, update } = setup(options);
  expect((await POST(request)).status).toBe(status);
  expect(commandService.submitCommand).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it('does not save when the provider returns no edited content', async () => {
  const { request, update } = setup({ results: [{ deep_thinking: 'No actual copy' }] });
  expect((await POST(request)).status).toBe(502);
  expect(update).not.toHaveBeenCalled();
});