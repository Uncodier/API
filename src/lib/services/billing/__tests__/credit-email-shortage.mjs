import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const db = new PGlite();
const migrate = name => db.exec(readFileSync(new URL(`../../../../../supabase/migrations/${name}.sql`, import.meta.url), 'utf8'));
const owner = randomUUID(), site = randomUUID(), other = randomUUID();
const claim = async (id, required) => (await db.query(`SELECT public.claim_insufficient_credit_email($1, repeat('a',64), $2, $3) result`, [id, owner, required])).rows[0].result;
const age = () => db.exec(`UPDATE insufficient_credit_email_site_gates SET last_attempt_at = now() - interval '7 days';
  UPDATE insufficient_credit_email_recipient_gates SET attempted_at = ARRAY[now() - interval '7 days'];`);
try {
  await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE TABLE sites(id uuid PRIMARY KEY, user_id uuid, archived_at timestamptz);
    CREATE TABLE billing(site_id uuid PRIMARY KEY, credits_available numeric, account_balance numeric);`);
  for (const id of [site, other]) {
    await db.query('INSERT INTO sites VALUES ($1,$2,NULL)', [id,owner]);
    await db.query('INSERT INTO billing VALUES ($1,0.0166,NULL)', [id]);
  }
  await migrate('20261021230000_insufficient_credit_email_admission');
  await db.query(`SELECT claim_insufficient_credit_email($1,repeat('a',64),$2)`, [site,owner]);
  await age();
  await migrate('20261223233000_credit_email_shortage');
  await migrate('20261224005000_credit_notice_rolling_compat');
  const legacy = async () => (await db.query(`SELECT public.claim_insufficient_credit_email($1, repeat('a',64), $2) result`, [site, owner])).rows[0].result;
  await db.exec('SET ROLE service_role');
  assert.equal((await legacy()).reason, 'site_rate_limited');
  await db.exec('RESET ROLE');
  assert.equal((await claim(site,0.1)).acquired,false);
  const wallet = amount => db.query('UPDATE billing SET account_balance=$2 WHERE site_id=$1',[site,amount]);
  await wallet(0.05);
  assert.equal((await claim(site,0.1)).acquired,false);
  await wallet(0.0834);
  assert.equal((await legacy()).reason, 'shortage_unconfirmed');
  assert.equal((await claim(site,0.1)).reason,'shortage_unconfirmed');
  await wallet(0);
  assert.equal((await claim(site,0.25)).acquired,true);
  assert.equal((await claim(other,0.1)).reason,'recipient_rate_limited');
  await age();
  await wallet(0.12);
  assert.equal((await claim(site,1)).acquired,false);
  await wallet(1);
  await wallet(0);
  assert.equal((await claim(site,0.1)).acquired,true);
  console.log('PASS migration, legacy suppression, partial and full recovery, stale failures, cross-site cooldown');
} finally { await db.close(); }
