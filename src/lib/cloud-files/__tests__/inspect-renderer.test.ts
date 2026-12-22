import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { Sandbox } from '@vercel/sandbox';
import { renderCloudHtml } from '../inspect-renderer';

jest.mock('@vercel/sandbox', () => ({ Sandbox: { create: jest.fn() } }));
jest.mock('../../harness/sandbox-auth', () => ({ resolveSandboxAuth: () => ({}) }));

const exampleLogs = { console: ['log: hello'], page_errors: [], failed_requests: [] };
const jpeg = Buffer.from([255, 216, 255, 217]);
function fixture() {
  const box = {
    update: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    writeFiles: jest.fn().mockResolvedValue(undefined),
    runCommand: jest.fn().mockResolvedValue({ exitCode: 0 }),
    readFile: jest.fn(async ({ path }: { path: string }) =>
      Readable.from([path.endsWith('.jpg') ? jpeg : Buffer.from(JSON.stringify(exampleLogs))])),
  };
  jest.mocked(Sandbox.create).mockResolvedValue(box as unknown as Awaited<ReturnType<typeof Sandbox.create>>);
  return box;
}

beforeEach(() => jest.clearAllMocks());

it('boots an empty disposable VM, provisions only fixed packages, then denies egress before sending HTML', async () => {
  const box = fixture();
  const html = '<script>console.log("document marker")</script>';
  expect(await renderCloudHtml(html, 'mobile')).toEqual({ ...exampleLogs, screenshot: jpeg });
  expect(Sandbox.create).toHaveBeenCalledWith({ runtime: 'node22', env: {}, ports: [], resources: { vcpus: 1 },
    persistent: false, timeout: 120000, signal: expect.anything(), networkPolicy: { allow: ['registry.npmjs.org'] } });
  const [install, render] = box.runCommand.mock.calls.map(([arg]) => arg);
  expect(install.args).toEqual(expect.arrayContaining(['--ignore-scripts', 'puppeteer-core@24.35.0', '@sparticuz/chromium@143.0.0']));
  expect(box.update).toHaveBeenCalledWith({ networkPolicy: 'deny-all' }, { signal: expect.anything() });
  expect(box.update.mock.invocationCallOrder[0]).toBeGreaterThan(box.runCommand.mock.invocationCallOrder[0]);
  expect(box.writeFiles.mock.invocationCallOrder[0]).toBeGreaterThan(box.update.mock.invocationCallOrder[0]);
  expect(box.runCommand.mock.invocationCallOrder[1]).toBeGreaterThan(box.writeFiles.mock.invocationCallOrder[0]);
  const [worker, document] = box.writeFiles.mock.calls[0][0];
  expect(worker.content.toString()).not.toContain(html);
  expect(document.content.toString()).toBe(html);
  expect(JSON.stringify([render, install])).not.toContain('document marker');
  expect(render.args.at(-1)).toBe('mobile');
  expect(render.timeoutMs).toBeLessThanOrEqual(30000);
  expect(box.stop).toHaveBeenCalledTimes(1);
});

it.each(['install', 'isolate', 'upload', 'render'])('fails closed and stops the VM after %s failure', async (phase) => {
  const box = fixture();
  if (phase === 'install') box.runCommand.mockResolvedValueOnce({ exitCode: 1 });
  if (phase === 'isolate') box.update.mockRejectedValueOnce(new Error('control plane details'));
  if (phase === 'upload') box.writeFiles.mockRejectedValueOnce(new Error('upload details'));
  if (phase === 'render') box.runCommand.mockResolvedValueOnce({ exitCode: 0 }).mockResolvedValueOnce({ exitCode: 1 });
  await expect(renderCloudHtml('hello', 'desktop')).rejects.toThrow(/^Cloud HTML renderer failed to (provision|isolate|render)$/);
  if (phase === 'install' || phase === 'isolate') expect(box.writeFiles).not.toHaveBeenCalled();
  expect(box.readFile).not.toHaveBeenCalled();
  expect(box.stop).toHaveBeenCalledTimes(1);
});

it('checks input bytes and viewport before provisioning', async () => {
  await expect(renderCloudHtml('é'.repeat(524289), 'mobile')).rejects.toThrow('1 MiB');
  await expect(renderCloudHtml('hi', 'unknown' as 'mobile')).rejects.toThrow('viewport');
  expect(Sandbox.create).not.toHaveBeenCalled();
});

it.each(['oversize', 'corrupt', 'malformed diagnostics'])('discards %s output', async kind => {
  const box = fixture();
  if (kind === 'malformed diagnostics') box.readFile.mockResolvedValueOnce(Readable.from([jpeg]))
    .mockResolvedValueOnce(Readable.from([Buffer.from(JSON.stringify({ ...exampleLogs, console: ['x'.repeat(513)] }))]));
  else box.readFile.mockResolvedValueOnce(Readable.from(kind === 'oversize' ? [Buffer.alloc(512 * 1024), Buffer.alloc(1)] : [Buffer.from('text')]));
  await expect(renderCloudHtml('hi', 'desktop')).rejects.toThrow('read output');
  expect(box.stop).toHaveBeenCalledTimes(1);
});

// Exercise the actual worker against the installed Puppeteer/Chrome pair with
// a fixed benign fixture. Only the Linux binary locator and VM transport are
// substituted; production has no option to execute on the calling host.
const chrome = execFileSync(process.execPath, ['-p', "require('puppeteer').executablePath()"], { encoding: 'utf8' }).trim();
(existsSync(chrome) ? it : it.skip)('captures a real viewport and bounded runtime signals', async () => {
  const box = fixture();
  const dir = await mkdtemp(join(tmpdir(), 'inspect-fixture-'));
  try {
    const shim = join(dir, 'node_modules', '@sparticuz', 'chromium');
    await mkdir(shim, { recursive: true });
    await writeFile(join(shim, 'index.js'), `exports.executablePath = () => ${JSON.stringify(chrome)}`);
    box.writeFiles.mockImplementation(async files => {
      for (const file of files) await writeFile(join(dir, basename(file.path)), file.content);
    });
    box.runCommand.mockResolvedValueOnce({ exitCode: 0 }).mockImplementationOnce(async ({ args, timeoutMs }) => {
      // Give local Chrome the same bounded startup and render window as the VM.
      await promisify(execFile)(process.execPath, ['render.cjs', args.at(-1)], { cwd: dir, timeout: timeoutMs,
        env: { NODE_ENV: 'test', HOME: dir, PATH: process.env.PATH, NODE_PATH: join(process.cwd(), 'node_modules') } });
      return { exitCode: 0 };
    });
    box.readFile.mockImplementation(async ({ path }) => Readable.from([await readFile(join(dir, path))]));
    const result = await renderCloudHtml(`<meta name="viewport" content="width=device-width"><h1>Test</h1>
      <img src="https://example.invalid/test"><script>console.log(innerWidth);
      for(let i=0;i<30;i++) console.log('x'.repeat(1000)); throw new Error('fixture error')</script>`, 'mobile');
    expect(result.screenshot.length).toBeGreaterThan(1000);
    expect(result.console).toContain('log: 390');
    expect(result.console).toHaveLength(24);
    expect(Math.max(...result.console.map(s => s.length))).toBe(512);
    expect(result.page_errors.join()).toContain('fixture error');
    expect(result.failed_requests.join()).toContain('https://example.invalid');
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 40000);