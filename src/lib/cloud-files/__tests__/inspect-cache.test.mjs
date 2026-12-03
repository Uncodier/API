import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('screenshot cache enforces revision FK, digest, bounded viewport slots, privacy and cascading deletion', async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table public.cloud_file_revisions(file_id uuid,version integer,primary key(file_id,version));`);
    await db.exec(readFileSync(new URL('../../../../supabase/migrations/20261202010000_cloud_file_screenshots.sql', import.meta.url), 'utf8'));
    const id = randomUUID(), bytes = Buffer.from([255,216,255,217]);
    const hash = createHash('sha256').update(bytes).digest('hex');
    await db.query('insert into cloud_file_revisions values ($1,1)', [id]);
    const insert = (version, viewport, digest) => db.query('insert into cloud_file_screenshots values($1,$2,$3,$4,$5)', [id, version, viewport, bytes, digest]);
    await db.exec('set role service_role');
    await insert(1, 'desktop', hash);
    await assert.rejects(insert(1, 'desktop', hash));
    await assert.rejects(insert(2, 'mobile', hash));
    await assert.rejects(insert(1, 'mobile', 'a'.repeat(64)));
    await assert.rejects(insert(1, 'arbitrary', hash));
    for (const role of ['authenticated', 'anon']) {
      await db.exec(`reset role; set role ${role}`);
      await assert.rejects(db.query('select * from cloud_file_screenshots'), /permission denied/);
    }
    await db.exec('reset role; delete from cloud_file_revisions;');
    assert.equal((await db.query('select * from cloud_file_screenshots')).rows.length, 0);
  } finally { await db.close(); }
});