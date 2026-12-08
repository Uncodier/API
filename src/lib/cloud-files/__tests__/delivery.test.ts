import { createHash, randomUUID } from 'node:crypto';
import { deliverFileTool } from '@/app/api/robots/instance/assistant/deliver-file-tool';
import { resolveAssistantFileEnvironment } from '@/app/api/robots/instance/assistant/cloud-context';
import { filterRequirementEnvironmentTools } from '@/app/api/robots/instance/assistant/requirement-host';
import { routeTools } from '@/app/api/agents/tools/router/assistantProtocol';
import { assertToolScreenAccess, ToolScreenAccessDenied } from '@/app/api/agents/tools/router/screen-access';
import { createCloudFileStore } from '../store';
import { publishCloudRevision } from '../git';
import { prepareCloudImage } from '../cloud-image';
import { inspectCloudRevision } from '../inspect';
import type { CloudRevision } from '../types';

jest.mock('@/app/api/robots/instance/assistant/cloud-context', () => ({ resolveAssistantFileEnvironment: jest.fn() }));
jest.mock('../store', () => ({
  ...jest.requireActual('../store'), createCloudFileStore: jest.fn(),
}));
jest.mock('../git', () => ({ ...jest.requireActual('../git'), publishCloudRevision: jest.fn() }));
jest.mock('../cloud-image', () => ({ prepareCloudImage: jest.fn() }));
jest.mock('../inspect', () => ({ inspectCloudRevision: jest.fn() }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: {} }));
jest.mock('@/lib/services/embeddings-service', () => ({}));
jest.mock('@/app/api/agents/tools/router/screen-access', () => ({
  ...jest.requireActual('@/app/api/agents/tools/router/screen-access'),
  assertToolScreenAccess: jest.fn(),
  loadToolScreenAccess: jest.fn(async () => ({ isAdmin: true, blockedScreens: [] })),
}));

const scope = { siteId: randomUUID(), userId: randomUUID(), instanceId: randomUUID() };
const requirementId = randomUUID();
let revision: CloudRevision;
let store: ReturnType<typeof createCloudFileStore>;
beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(assertToolScreenAccess).mockResolvedValue(undefined);
  jest.mocked(resolveAssistantFileEnvironment).mockResolvedValue({ environment: 'workspace', requirementId });
  const content = '<!doctype html><title>Quarterly results</title><h1>Quarterly results</h1>';
  revision = { file_id: randomUUID(), version: 1, instance_id: scope.instanceId, requirement_id: requirementId,
    name: 'results.html', mime: 'text/html', content, bytes: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex'), git_status: 'pending' };
  store = { write: jest.fn(async () => ({ ...revision, state: 'created' })),
    read: jest.fn(async () => revision), list: jest.fn(async () => ({ files: [revision], next_offset: null })),
  } as unknown as ReturnType<typeof createCloudFileStore>;
  jest.mocked(createCloudFileStore).mockReturnValue(store);
  jest.mocked(publishCloudRevision).mockImplementation(async (_scope, saved) => ({ ...saved,
    git_status: 'committed', git_commit_sha: 'a'.repeat(40) }));
});
const tool = () => deliverFileTool(scope.siteId, scope.userId, scope.instanceId);
const create = () => ({ action: 'create', name: revision.name, mime: revision.mime, content: revision.content });

it('clones exact historical bytes through delivery and targets only the copy for subsequent edits', async () => {
  const content = '🎬'.repeat(6000) + '<button>Play</button>';
  const source = { ...revision, version: 32, content, bytes: Buffer.byteLength(content),
    sha256: createHash('sha256').update(content).digest('hex') };
  const copy = { ...source, file_id: randomUUID(), name: 'edited.html', version: 1 };
  jest.mocked(store.read).mockResolvedValue(source);
  jest.mocked(store.write).mockResolvedValueOnce({ ...copy, state: 'created' });
  const delivery = tool();
  expect(delivery.parameters.properties.action).toMatchObject({ enum: expect.arrayContaining(['clone_version']) });
  const result = await delivery.execute({ action: 'clone_version', file_id: source.file_id, version: 32, name: copy.name });
  expect(store.read).toHaveBeenCalledWith({ ...scope, requirementId }, source.file_id, 32);
  expect(store.write).toHaveBeenCalledWith({ ...scope, requirementId }, { action: 'create', operation_id: expect.any(String),
    content, mime: source.mime, name: copy.name });
  expect(result).toMatchObject({ ok: true, output: { saved: true, file_id: copy.file_id, version: 1, sha256: source.sha256 } });
  expect(result).not.toHaveProperty('output.content');
  if (!('output' in result)) throw new Error('Missing clone receipt');
  const edit = { action: 'patch', file_id: result.output.file_id, expected_version: result.output.version,
    changes: [{ old_text: '>Play<', new_text: '>Reproducir<' }] };
  await delivery.execute(edit);
  expect(store.write).toHaveBeenLastCalledWith({ ...scope, requirementId }, { ...edit, operation_id: expect.any(String) });
});

it('never creates a clone for missing, incorrect or out-of-scope source revisions', async () => {
  const args = { action: 'clone_version', file_id: revision.file_id, version: 32, name: 'copy.html' };
  jest.mocked(store.read).mockResolvedValueOnce(null).mockResolvedValueOnce(revision)
    .mockResolvedValueOnce({ ...revision, version: 32, requirement_id: randomUUID() });
  for (const code of ['not_found', 'unavailable', 'forbidden']) {
    expect(await tool().execute(args)).toMatchObject({ ok: false, error: { code } });
  }
  for (const invalid of [{ version: undefined }, { content: 'override' }, { name: '../copy.html' }]) {
    expect(await tool().execute({ ...args, ...invalid })).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  }
  expect(store.read).toHaveBeenCalledTimes(3);
  expect(store.write).not.toHaveBeenCalled();
  expect(publishCloudRevision).not.toHaveBeenCalled();
});

it('allows read pagination across the full document size in the routed schema', () => {
  expect(tool().parameters.properties.offset).toMatchObject({ maximum: 262144 });
});

it.each(['cloud', 'workspace', undefined] as const)('exposes delivery on demand without weakening the %s file boundary', environment => {
  const tools = filterRequirementEnvironmentTools(environment, [tool()]);
  expect(tools.map(tool => tool.name)).toEqual(['deliver_file']);
  expect(routeTools(tools, scope).map(tool => tool.name)).toEqual(['tools']);
  expect(resolveAssistantFileEnvironment).not.toHaveBeenCalled();
  expect(createCloudFileStore).not.toHaveBeenCalled();
});

it('saves a workspace agent document and pushes with the persisted requirement binding', async () => {
  const result = await tool().execute(create());
  expect(result).toMatchObject({ ok: true, output: { saved: true, git_status: 'committed',
    git_commit_sha: 'a'.repeat(40), file_id: revision.file_id, version: 1, download_url: expect.any(String) } });
  expect(store.write).toHaveBeenCalledWith({ ...scope, requirementId }, expect.objectContaining(create()));
  expect(publishCloudRevision).toHaveBeenCalledTimes(1);
  expect(assertToolScreenAccess).toHaveBeenCalledWith('write_cloud_file', { ...scope, requirementId });
});

it('also supports standalone agents with no requirement', async () => {
  jest.mocked(resolveAssistantFileEnvironment).mockResolvedValue({});
  revision.requirement_id = null;
  expect(await tool().execute(create())).toMatchObject({ ok: true, output: { saved: true } });
  expect(store.write).toHaveBeenCalledWith({ ...scope, requirementId: undefined }, expect.anything());
});

it.each(['list', 'read'])('supports %s without triggering a push', async action => {
  const args = action === 'read' ? { file_id: revision.file_id } : {};
  expect(await tool().execute({ action, ...args })).toMatchObject({ ok: true });
  expect(store.write).not.toHaveBeenCalled();
  expect(publishCloudRevision).not.toHaveBeenCalled();
});

it('inspects the requested saved revision and viewport without writing or pushing the document', async () => {
  const delivery = tool();
  expect(delivery.parameters.properties.action).toMatchObject({ enum: expect.arrayContaining(['inspect']) });
  expect(delivery.parameters.properties.viewport).toMatchObject({ enum: ['desktop', 'mobile'] });
  const args = { file_id: revision.file_id, version: revision.version, viewport: 'mobile' as const };
  const receipt = { ...args, sha256: revision.sha256, screenshot_status: 'saved',
    screenshot_url: `/api/robots/instance/${scope.instanceId}/cloud-files/${args.file_id}?version=1&format=screenshot`,
    console: [], page_errors: [], failed_requests: [], coverage: 'Initial viewport only.' };
  jest.mocked(inspectCloudRevision).mockResolvedValue({ ...receipt, visual: 'unavailable' });
  expect(await delivery.execute({ action: 'inspect', ...args })).toMatchObject({ ok: true, output: receipt });
  expect(inspectCloudRevision).toHaveBeenCalledWith({ ...scope, requirementId }, revision, 'mobile', expect.any(Function), expect.any(String));
  expect(store.read).toHaveBeenCalledWith({ ...scope, requirementId }, args.file_id, args.version);
  expect(assertToolScreenAccess).toHaveBeenCalledWith('inspect_cloud_file', { ...scope, requirementId });
  expect(store.write).not.toHaveBeenCalled();
  expect(publishCloudRevision).not.toHaveBeenCalled();
});

it.each([{ version: undefined }, { viewport: 'other' }, { requirement_id: randomUUID() }])(
  'rejects invalid inspection arguments before reading or rendering', async override => {
    const result = await tool().execute({ action: 'inspect', file_id: revision.file_id, version: 1, ...override });
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(store.read).not.toHaveBeenCalled();
    expect(inspectCloudRevision).not.toHaveBeenCalled();
  });

it('preserves the saved receipt when Git is unavailable', async () => {
  jest.mocked(publishCloudRevision).mockRejectedValue(new Error('Offline Git unavailable'));
  expect(await tool().execute(create())).toMatchObject({ ok: true, output: { saved: true, git_status: 'pending' } });
});

it.each([
  { requirement_id: randomUUID() }, { site_id: randomUUID() }, { user_id: randomUUID() },
  { name: '../app/page.tsx' }, { mime: 'application/pdf' }, { content: 'a'.repeat(262145) },
])('rejects unsafe or unsupported delivery input %j', async override => {
  expect(await tool().execute({ ...create(), ...override })).toMatchObject({ ok: false });
  expect(store.write).not.toHaveBeenCalled();
  expect(publishCloudRevision).not.toHaveBeenCalled();
});

it('does not grant writes when the actor lacks assets access', async () => {
  jest.mocked(assertToolScreenAccess).mockRejectedValue(new ToolScreenAccessDenied());
  expect(await tool().execute(create())).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  expect(store.write).not.toHaveBeenCalled();
});

it('does not resolve or write without a host user identity', async () => {
  expect(await deliverFileTool(scope.siteId, undefined, scope.instanceId).execute(create()))
    .toMatchObject({ ok: false, error: { code: 'forbidden' } });
  expect(resolveAssistantFileEnvironment).not.toHaveBeenCalled();
});

it('stops before writing when the requirement binding changes', async () => {
  jest.mocked(resolveAssistantFileEnvironment).mockResolvedValueOnce({ environment: 'workspace', requirementId })
    .mockResolvedValue({ environment: 'workspace', requirementId: randomUUID() });
  expect(await tool().execute(create())).toMatchObject({ ok: false, error: { code: 'inactive' } });
  expect(store.write).not.toHaveBeenCalled();
});

it('keeps canonical version-fenced edits and conflict receipts', async () => {
  jest.mocked(store.write).mockResolvedValue({ ...revision, state: 'conflict' });
  expect(await tool().execute({ action: 'replace', file_id: revision.file_id, expected_version: 1, content: 'New version' }))
    .toMatchObject({ ok: false, error: { code: 'conflict' } });
  expect(publishCloudRevision).not.toHaveBeenCalled();
});

it('uses the host binding and scoped access check before image preparation', async () => {
  const args = { action: 'prepare_image', source_url: 'https://images.example.test/mail.svg' };
  jest.mocked(prepareCloudImage).mockResolvedValue({ error: 'image_unverified' });
  await expect(tool().execute(args)).resolves.toMatchObject({ ok: false, error: { code: 'image_unverified' } });
  expect(store.list).toHaveBeenCalledWith({ ...scope, requirementId }, { limit: 1, requirement_id: requirementId });
  expect(prepareCloudImage).toHaveBeenCalledWith(args.source_url, scope.siteId);
  jest.mocked(prepareCloudImage).mockClear();
  jest.mocked(assertToolScreenAccess).mockRejectedValueOnce(new ToolScreenAccessDenied());
  await expect(tool().execute(args)).resolves.toMatchObject({ ok: false, error: { code: 'forbidden' } });
  expect(prepareCloudImage).not.toHaveBeenCalled();
});
