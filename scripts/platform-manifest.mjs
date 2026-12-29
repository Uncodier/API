import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// A release may stage a trusted web artifact. Never fetch URLs or execute code from another checkout.
const target = fileURLToPath(new URL('../src/lib/tools/platform-manifest.json', import.meta.url));
const source = process.env.MAKINARI_PLATFORM_MANIFEST || target;
const key = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/);
const text = z.string().min(1).max(2000);
const schema = z.object({ version: z.literal(1), apps: z.array(z.object({
  key, area: key, title: text, screens: z.array(key).min(1), groups: z.array(text), aliases: z.array(text),
  faq: z.array(z.object({ question: text, answer: text }).strict()),
}).strict()).min(1) }).strict();

const file = statSync(source);
if (!file.isFile() || file.size > 2_000_000) throw Error('Expected a bounded launcher artifact');
const json = readFileSync(source, 'utf8');
const result = schema.safeParse(JSON.parse(json));
if (!result.success) throw Error('Invalid Makinari platform manifest');
const { apps } = result.data;
if (new Set(apps.map(app => app.key)).size !== apps.length || apps.some(app => !app.screens.includes(app.key))) {
  throw Error('Invalid launcher screen keys');
}
if (source !== target && json !== readFileSync(target, 'utf8')) {
  if (process.argv.includes('--check')) throw Error('Bundled platform manifest differs from the staged web artifact');
  writeFileSync(target, json);
}
console.log(`Platform manifest v1: ${apps.length} destinations (${source === target ? 'bundled' : 'staged'}).`);