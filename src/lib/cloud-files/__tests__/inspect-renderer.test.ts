import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { Sandbox } from '@vercel/sandbox';
import { renderCanvasStage, renderCloudHtml, type StageRisk } from '../inspect-renderer';
import { compileComponent } from '../../canvas/assistant/components';
import { previewStage, previewSheet } from '../../canvas/assistant/preview-stage';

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

it('constrains stage size, disables page scripts and stops before provisioning on cancellation',async()=>{
  const box=fixture();
  await expect(renderCanvasStage('test',1441,120)).rejects.toThrow('Invalid stage');
  await expect(renderCanvasStage('test',100,120,AbortSignal.abort())).rejects.toThrow();
  expect(Sandbox.create).not.toHaveBeenCalled();
  expect(await renderCanvasStage('test',720,1440)).toEqual(jpeg);
  expect(box.writeFiles.mock.calls[0][0][0].content.toString()).toContain('if (stage) await page.setJavaScriptEnabled(false)');
  expect(box.runCommand.mock.calls[1][0].args.at(-1)).toBe('stage:720x1440');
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
    box.runCommand.mockImplementation(async ({ cmd, args, timeoutMs }) => {
      if(cmd==='npm')return {exitCode:0};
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
    const source=`<main class="cv-stage" data-cv-runtime="1" data-width="400" data-height="800" data-duration-ms="3000"><div class="cv-layer cv-html" data-layer-id="a" data-in="1500" style="--w:400px;--h:800px;background:#904055"><span style="font-size:72px">Visible</span></div></main>`;
    const capture=async(ms:number)=>{
      const stage=previewStage(source,ms);
      const image=await renderCanvasStage(stage.document,stage.width,stage.height);
      const marker=image.indexOf(Buffer.from([0xff,0xc0]));
      expect(marker).toBeGreaterThan(0);
      expect([image.readUInt16BE(marker+7),image.readUInt16BE(marker+5)]).toEqual([720,1440]);
      return image;
    };
    const before=await capture(1499),after=await capture(1500);
    expect(before.equals(after)).toBe(false);
    const sheet=previewSheet(source,[0,400,800,1200,1499,1500,1600,2000,2999]);
    const calls=box.writeFiles.mock.calls.length;
    const grid=await renderCanvasStage(sheet.document,sheet.width,sheet.height);
    expect(box.writeFiles).toHaveBeenCalledTimes(calls+1);
    const header=grid.indexOf(Buffer.from([0xff,0xc0]));
    expect(header).toBeGreaterThan(0);
    expect([grid.readUInt16BE(header+7),grid.readUInt16BE(header+5)]).toEqual([sheet.width,sheet.height]);
    expect(grid.length).toBeGreaterThan(1000);
    const reveal=compileComponent({recipe:'reveal',width:3840,height:2160,label:'Find solar installers in Austin. Draft a campaign and book demos for tomorrow at 10 AM.',detail:'Ready for review: confirmed by your team'});
    const sample=previewSheet(`<main class="cv-stage" data-cv-runtime="1" data-width="3840" data-height="2160" data-duration-ms="6000">
      ${reveal.html}<div class="cv-layer cv-text" data-layer-id="test" data-in="3000" style="--w:50px;--h:25px;font-size:48px;color:#101010;background:#101010">Long overflow test</div></main>`,[1500,3500]);
    const risks:StageRisk[]=[];
    await renderCanvasStage(sample.document,sample.width,sample.height,undefined,risks);
    expect(risks).toContainEqual({cell:1,layer:1,issue:'overflow'});
    expect(risks).toContainEqual({cell:1,layer:1,issue:'low_contrast'});
    expect(risks.some(r=>r.cell===0 && r.issue==='overflow')).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 40000);