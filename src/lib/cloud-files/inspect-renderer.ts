import type { Sandbox } from '@vercel/sandbox';
import { resolveSandboxAuth } from '../harness/sandbox-auth';
import { z } from 'zod';

const riskSchema=z.object({cell:z.number().int().min(0).max(8),layer:z.number().int().min(0).max(511),
  issue:z.enum(['overflow','low_contrast','clipped','overlap'])}).strict();
export type StageRisk=z.infer<typeof riskSchema>;

export interface CloudHtmlRender {
  screenshot: Buffer;
  console: string[];
  page_errors: string[];
  failed_requests: string[];
  layout?:StageRisk[];
}

const MAX_JPEG = 512 * 1024;
const MAX_EVENTS = 24;
const MAX_TEXT = 512;
const WORKDIR = '/vercel/sandbox';
const LIFETIME_MS = 120_000;

// This program runs ONLY in the disposable VM. HTML is a data file, never
// source code for Node or a shell. No local browser fallback on any error.
const worker = `
const fs = require('node:fs/promises');
const puppeteer = require('puppeteer-core');
// The node22 sandbox runs Amazon Linux 2023. Select Sparticuz's bundled
// libnss/fontconfig environment before loading the module.
process.env.AWS_EXECUTION_ENV = 'AWS_Lambda_nodejs22.x';
const chromium = require('@sparticuz/chromium');
async function main() {
  const html = await fs.readFile('document.html', 'utf8');
  const mobile = process.argv[2] === 'mobile';
  const stage = /^stage:([0-9]+)x([0-9]+)$/.exec(process.argv[2]);
  const browser = await puppeteer.launch({
    executablePath: await chromium.executablePath(), headless: 'shell', pipe: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    env: {HOME:'/tmp', TMPDIR:'/tmp', LD_LIBRARY_PATH:process.env.LD_LIBRARY_PATH,
      FONTCONFIG_PATH:process.env.FONTCONFIG_PATH},
    defaultViewport: {width:stage ? Number(stage[1]) : mobile ? 390 : 1440, height:stage ? Number(stage[2]) : mobile ? 844 : 900,
      isMobile:mobile, hasTouch:mobile, deviceScaleFactor:1},
    timeout:10000, protocolTimeout:10000
  });
  try {
    const page = await browser.newPage();
    if (stage) await page.setJavaScriptEnabled(false);
    const logs = {console: [], page_errors: [], failed_requests: []};
    const record = (list, text) => {
      if (list.length < ${MAX_EVENTS}) list.push(String(text).slice(0, ${MAX_TEXT}));
    };
    page.on('console', m => record(logs.console, m.type() + ': ' + m.text()));
    page.on('pageerror', e => record(logs.page_errors, e.message || e));
    const origin = raw => {
      try { const u = new URL(raw); return u.origin === 'null' ? u.protocol : u.origin; }
      catch { return 'invalid URL'; }
    };
    page.on('requestfailed', r => record(logs.failed_requests,
      r.resourceType() + ' ' + origin(r.url()) + ': ' + (r.failure()?.errorText || 'failed')));
    // CSP may reject a resource before Puppeteer sees a network request.
    const cdp = await page.createCDPSession();
    cdp.on('Audits.issueAdded', ({issue}) => {
      const blocked = issue.details.contentSecurityPolicyIssueDetails;
      if (blocked?.blockedURL) record(logs.failed_requests, blocked.violatedDirective + ' ' + origin(blocked.blockedURL) + ': blocked');
    });
    await cdp.send('Audits.enable');
    // Synthetic response with an opaque sandboxed origin. Never navigate to
    // file:// or serve an HTTP listener. Interception/CSP are defense in depth;
    // the VM network policy is the execution boundary (including new targets).
    const url = 'https://document.invalid/';
    const csp = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";
    let initial = true;
    await page.setRequestInterception(true);
    page.on('request', r => {
      let action;
      if (initial && r.url() === url && r.isNavigationRequest() && r.frame() === page.mainFrame()) {
        initial = false;
        action = r.respond({status:200, contentType:'text/html; charset=utf-8',
          headers:{'content-security-policy':csp}, body:html});
      } else if (!r.isNavigationRequest() && /^(data|blob):/.test(r.url())) action = r.continue();
      else action = r.abort('blockedbyclient');
      action.catch(() => {}); // Target can disappear during teardown.
    });
    await page.goto(url, {waitUntil:'load', timeout:8000});
    await new Promise(r => setTimeout(r, 250));
    // Fixed DevTools probe; never enable page scripts or return authored text.
    if(stage) logs.layout=await page.evaluate(()=>{
      const issues=[];
      const luminance=color=>{
        if(!color.startsWith('rgb('))return null;
        const channels=color.slice(4,-1).split(',').map(v=>Number(v)/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4);
        return channels[0]*0.2126+channels[1]*0.7152+channels[2]*0.0722;
      };
      for(const [cell,root] of Array.from(document.querySelectorAll('body>section>.stage')).entries()){
        const stageBox=root.getBoundingClientRect(),seen=[];
        for(const el of root.querySelectorAll('[data-cv-l]')){
          if(issues.length>=24)break;
          const layer=Number(el.dataset.cvL),box=el.getBoundingClientRect();
          const report=issue=>{if(issues.length<24&&!issues.some(r=>r.cell===cell&&r.layer===layer&&r.issue===issue))issues.push({cell,layer,issue})};
          if(!box.width||!box.height)continue;
          if(box.left<stageBox.left-1||box.top<stageBox.top-1||box.right>stageBox.right+1||box.bottom>stageBox.bottom+1)report('clipped');
          if(!el.textContent.trim())continue;
          const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
          for(let node=walker.nextNode();node;node=walker.nextNode()){
            if(!node.textContent.trim())continue;
            const parent=node.parentElement,style=getComputedStyle(parent);
            const range=document.createRange();range.selectNodeContents(node);
            const rect=range.getBoundingClientRect();if(!rect.width||!rect.height)continue;
            if(rect.left<box.left-1||rect.top<box.top-1||rect.right>box.right+1||rect.bottom>box.bottom+1)report('overflow');
            for(const prev of seen){
              if(prev.layer===layer)continue;
              const b=prev.rect,dx=Math.min(b.right,rect.right)-Math.max(b.left,rect.left),dy=Math.min(b.bottom,rect.bottom)-Math.max(b.top,rect.top);
              if(dx>0&&dy>0&&dx*dy>0.25*Math.min(b.width*b.height,rect.width*rect.height)){report('overlap');break;}
            }
            if(seen.length<256)seen.push({layer,rect});
            const ink=luminance(style.color);
            for(let owner=parent;owner&&owner!==root;owner=owner.parentElement){
              const color=getComputedStyle(owner).backgroundColor;
              if(color==='rgba(0, 0, 0, 0)')continue;
              const bg=luminance(color);
              if(ink!==null&&bg!==null&&(Math.max(ink,bg)+0.05)/(Math.min(ink,bg)+0.05)<3)report('low_contrast');
              break;
            }
          }
        }
      }
      return issues;
    });
    const jpeg = await page.screenshot({type:'jpeg', quality:70, fullPage:false});
    if (jpeg.length > ${MAX_JPEG}) throw new Error('image too large');
    await fs.writeFile('viewport.jpg', jpeg);
    await fs.writeFile('diagnostics.json', JSON.stringify(logs));
  } finally { await browser.close(); }
}
main().catch(() => {process.exitCode = 1;});
`;

async function readBounded(vm: Sandbox, path: string, limit: number, signal: AbortSignal) {
  const stream = await vm.readFile({ path, cwd: WORKDIR }, { signal });
  if (!stream) throw new Error('Missing renderer output');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Unexpected renderer output type');
    size += chunk.length;
    if (size > limit) throw new Error('Renderer output exceeded limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function events(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_EVENTS ||
    !value.every(s => typeof s === 'string' && s.length <= MAX_TEXT)) throw new Error('Invalid diagnostics');
  return value;
}

/** Node runtime only. Results are untrusted, document-controlled data. */
export async function renderCloudHtml(html: string, viewport: 'desktop' | 'mobile'): Promise<CloudHtmlRender> {
  if (viewport !== 'desktop' && viewport !== 'mobile') throw new Error('Invalid viewport');
  return renderInSandbox(html, viewport);
}

/** Inert Canvas projection only. No authored scripts, network or local browser fallback. */
export async function renderCanvasStage(html: string, width: number, height: number, signal?: AbortSignal,layout?:StageRisk[]) {
  if (![width,height].every(n=>Number.isInteger(n) && n>0 && n<=1440)) throw new Error('Invalid stage');
  const result=await renderInSandbox(html,`stage:${width}x${height}`,signal);
  if(result.layout)layout?.push(...result.layout);
  return result.screenshot;
}

async function renderInSandbox(html: string, viewport: string, parent?:AbortSignal): Promise<CloudHtmlRender> {
  if (typeof html !== 'string' || Buffer.byteLength(html) > 1024 * 1024) throw new Error('Expected HTML up to 1 MiB');
  const { Sandbox } = await import('@vercel/sandbox');
  const timeout = AbortSignal.timeout(LIFETIME_MS);
  const signal = parent ? AbortSignal.any([parent,timeout]) : timeout;
  signal.throwIfAborted();
  let vm: Sandbox | undefined;
  let phase = 'provision';
  try {
    vm = await Sandbox.create({ ...resolveSandboxAuth(), runtime: 'node22', persistent: false,
      resources: { vcpus: 1 }, ports: [], env: {}, timeout: LIFETIME_MS, signal,
      networkPolicy: { allow: ['registry.npmjs.org'] } });
    // Same pinned, major-matched pair as the visual probe. No application
    // checkout, .npmrc, install scripts, browser download, or document yet.
    const install = await vm.runCommand({ cmd: 'npm', cwd: WORKDIR,
      args: ['install', '--registry=https://registry.npmjs.org', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund',
        'puppeteer-core@24.35.0', '@sparticuz/chromium@143.0.0'], timeoutMs: 70_000, signal });
    if (install.exitCode !== 0) throw new Error();
    phase = 'isolate';
    await vm.update({ networkPolicy: 'deny-all' }, { signal });
    phase = 'render';
    await vm.writeFiles([{ path: `${WORKDIR}/render.cjs`, content: Buffer.from(worker) },
      { path: `${WORKDIR}/document.html`, content: Buffer.from(html) }], { signal });
    // The SDK buffers command logs even when no sink is specified. The only
    // output channel we consume is the pair of size-limited files below.
    const command = await vm.runCommand({ cmd: 'sh', args: ['-c', 'exec node render.cjs "$1" >/dev/null 2>&1', 'render', viewport],
      cwd: WORKDIR, timeoutMs: 30_000, signal });
    if (command.exitCode !== 0) throw new Error();
    phase = 'read output';
    const screenshot = await readBounded(vm, 'viewport.jpg', MAX_JPEG, signal);
    if (screenshot.length < 4 || screenshot.readUInt16BE(0) !== 0xffd8 || screenshot.readUInt16BE(screenshot.length - 2) !== 0xffd9) throw new Error();
    const logs = JSON.parse((await readBounded(vm, 'diagnostics.json', 256 * 1024, signal)).toString('utf8'));
    return { screenshot, console: events(logs.console), page_errors: events(logs.page_errors), failed_requests: events(logs.failed_requests),
      ...(viewport.startsWith('stage:') && {layout:z.array(riskSchema).max(24).parse(logs.layout??[])}) };
  } catch {
    // SDK/command errors must not leak auth, document contents, or logs.
    throw new Error(`Cloud HTML renderer failed to ${phase}`);
  } finally {
    // VM TTL also applies if the caller terminates or the control plane is down.
    if (vm) await vm.stop({ signal: AbortSignal.timeout(5_000) }).catch(() => {});
  }
}