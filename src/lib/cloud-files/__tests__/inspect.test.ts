import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { renderCloudHtml } from '../inspect-renderer';
import { saveCloudScreenshot } from '../inspect-storage';
import { describeCloudScreenshot } from '../inspect-vision';
import { createCloudFileTools } from '../tools';
import type { CloudFileStore } from '../store';
import type { CloudRevision } from '../types';

jest.mock('../inspect-renderer', () => ({ renderCloudHtml: jest.fn() }));
jest.mock('../inspect-storage', () => ({ saveCloudScreenshot: jest.fn() }));
jest.mock('../inspect-vision', () => ({ describeCloudScreenshot: jest.fn() }));
jest.mock('@/app/api/agents/tools/router/screen-access', () => ({ ...jest.requireActual('@/app/api/agents/tools/router/screen-access'), assertToolScreenAccess: jest.fn() }));
jest.mock('@/lib/database/supabase-client', () => ({ supabaseAdmin: {} }));

function fixture() {
  const scope = { siteId: randomUUID(), userId: randomUUID(), instanceId: randomUUID() };
  const content = '<h1>Quarterly results</h1>';
  const revision: CloudRevision = { file_id: randomUUID(), version: 4, instance_id: scope.instanceId,
    requirement_id: null, mime: 'text/html', name: 'report.html', content, git_status: 'pending',
    bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') };
  const read = jest.fn(async () => revision as CloudRevision | null);
  const args = { file_id: revision.file_id, version: 4 };
  const run = createCloudFileTools(scope, async () => {}, { store: { read } as unknown as CloudFileStore })
    .find(t => t.name === 'inspect_cloud_file')!.execute;
  return { revision, args, read, run, scope };
}

beforeEach(() => jest.resetAllMocks());

it('renders the exact saved revision and returns private evidence without logging raw image data or credentials', async () => {
  const f = fixture();
  const secret = randomBytes(32).toString('hex'), screenshot = randomBytes(256);
  jest.mocked(renderCloudHtml).mockResolvedValue({ screenshot, console: [`warn: Bearer ${secret}`], page_errors: ['ReferenceError: missingLabel'], failed_requests: ['blocked font'] });
  jest.mocked(saveCloudScreenshot).mockResolvedValue('a'.repeat(64));
  jest.mocked(describeCloudScreenshot).mockResolvedValue('The heading is visible.');
  const result = await f.run({ ...f.args, viewport: 'mobile' });
  expect(result).toMatchObject({ ok: true, output: { ...f.args, viewport: 'mobile', console: ['warn: Bearer [REDACTED]'],
    visual: 'The heading is visible.', screenshot_status: 'saved', page_errors: ['ReferenceError: missingLabel'], failed_requests: ['blocked font'], screenshot_url: expect.stringContaining(`/${f.revision.file_id}?version=4&format=screenshot&viewport=mobile`) } });
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(result)).not.toContain(screenshot.toString('base64'));
  expect(renderCloudHtml).toHaveBeenCalledWith(f.revision.content, 'mobile');
  expect(describeCloudScreenshot).toHaveBeenCalledTimes(1);
  for (const args of f.read.mock.calls) expect(args).toEqual([f.scope, f.revision.file_id, 4]);
});

it('preserves browser evidence without claiming a retrievable image when screenshot storage is offline', async () => {
  const f = fixture();
  jest.mocked(renderCloudHtml).mockResolvedValue({ screenshot: Buffer.alloc(4), console: [], page_errors: ['missing'], failed_requests: [] });
  jest.mocked(saveCloudScreenshot).mockRejectedValue(new Error('Unavailable'));
  jest.mocked(describeCloudScreenshot).mockResolvedValue('Visual review unavailable.');
  expect(await f.run(f.args)).toMatchObject({ ok: true, output: { screenshot_url: null, screenshot_status: 'captured_not_stored',
    page_errors: ['missing'], visual: 'Visual review unavailable.' } });
});

it('requires a pinned revision, not a URL or another revision; refuses non-HTML and corrupt source before rendering', async () => {
  const f = fixture();
  expect(await f.run({ file_id: f.revision.file_id })).toMatchObject({ error: { code: 'invalid_input' } });
  expect(await f.run({ ...f.args, url: 'https://example.test' })).toMatchObject({ error: { code: 'invalid_input' } });
  expect(f.read).not.toHaveBeenCalled();
  expect(await f.run({ ...f.args, version: 1 })).toMatchObject({ ok: false });
  f.revision.mime = 'text/plain';
  expect(await f.run(f.args)).toMatchObject({ error: { code: 'unsupported_preview' } });
  f.revision.mime = 'text/html'; f.revision.content += 'corrupt';
  expect(await f.run(f.args)).toMatchObject({ ok: false });
  expect(renderCloudHtml).not.toHaveBeenCalled();
});

it('does not store, disclose or send pixels for visual feedback after access disappears during capture', async () => {
  const f = fixture();
  jest.mocked(renderCloudHtml).mockImplementation(async () => {
    f.read.mockResolvedValue(null);
    return { screenshot: Buffer.alloc(1), console: [], page_errors: [], failed_requests: [] };
  });
  expect(await f.run(f.args)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  expect(saveCloudScreenshot).not.toHaveBeenCalled(); expect(describeCloudScreenshot).not.toHaveBeenCalled();
});