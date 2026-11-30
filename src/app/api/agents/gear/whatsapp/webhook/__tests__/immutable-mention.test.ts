import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

it('finalizes only scoped media metadata with the immutable mention trigger active', () => {
  const fixture = resolve('src/app/api/agents/gear/whatsapp/webhook/__tests__/immutable-mention.fixture.ts');
  execFileSync(process.execPath, ['--import', 'tsx', fixture], { timeout: 30000 });
}, 35000);
