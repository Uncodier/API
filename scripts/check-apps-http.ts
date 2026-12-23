/** No HTTP by default. Never print keys, URLs, tenant identifiers, rows, cursors or exceptions. */
import { appsRegistry, activeSchemaInventory, firstProductProjection, stableProducts } from './apps-http-registry';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, writeFileSync } from 'node:fs';

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.log('Offline. Use --head for a zero-row access check or --page for one approved metadata page.');
    return;
  }
  if (args.length === 1 && ['--service-inventory', '--service-products', '--service-products-reconcile'].includes(args[0])) {
    // A private pipe to the operator only. Never send identifiers to terminal stdout or logs.
    const fd = Number(process.env.APPS_INVENTORY_PIPE_FD);
    if (!Number.isSafeInteger(fd) || fd < 3) throw new Error('Private inventory pipe required');
    const stat = fstatSync(fd);
    if (!stat.isFIFO() && !stat.isSocket()) throw new Error('Private inventory pipe required');
    let bytes: Buffer;
    if (args[0] === '--service-products-reconcile') {
      bytes = await stableProducts();
    } else if (args[0] === '--service-products') {
      bytes = await firstProductProjection();
    } else {
      const result = await activeSchemaInventory();
      if (result.state !== 'inventory') throw new Error('Incomplete registry');
      bytes = Buffer.from(JSON.stringify(result.schemas));
    }
    writeFileSync(fd, bytes);
    closeSync(fd);
    console.log(JSON.stringify({ count: JSON.parse(bytes.toString('utf8')).length, sha256: createHash('sha256').update(bytes).digest('hex') }));
    return;
  }
  if (args.length !== 1 || !['--head', '--page', '--service-head', '--service-page'].includes(args[0])) {
    throw new Error('Invalid operator mode');
  }
  const result = await appsRegistry(args[0].endsWith('head') ? 'head' : 'page', undefined, process.env,
    args[0].startsWith('--service-') ? 'service' : 'public');
  console.log(JSON.stringify({ state: result.state, visible: result.state === 'visible_page' ? result.rows.length : undefined }));
  if (result.state !== 'head_only' && result.state !== 'visible_page') process.exitCode = 2;
}

main().catch(() => { console.error('Apps HTTP check stopped.'); process.exitCode = 1; });