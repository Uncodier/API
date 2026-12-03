import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { imageBootstrap, root } from './image-reservation-bootstrap.mjs';

const db = new PGlite();
const value = async (sql, params) => (await db.query(sql, params)).rows[0].value;
const admit = site => value('SELECT public.check_assistant_inference_credits($1) value', [site]);
const bill = (site, id, cost) => value('SELECT public.bill_openrouter_generation($1,$2,$3) value', [site,id,cost]);
const wallet = (site, amount) => db.query('UPDATE billing SET account_balance=$2 WHERE site_id=$1', [site,amount]);
try {
  await db.exec(imageBootstrap);
  for (const migration of ['20261014230000_openrouter_actual_cost_ledger.sql',
    '20261118230000_withdrawable_credit_consumption.sql','20261202020000_assistant_inference_admission.sql']) {
    await db.exec(readFileSync(resolve(root,'supabase/migrations',migration),'utf8'));
  }
  await db.exec("SET request.jwt.claim.role='service_role'");
  const site = randomUUID(), other = randomUUID();
  for (const id of [site, other]) {
    await db.query('INSERT INTO sites(id) VALUES ($1)', [id]);
    await db.query('SELECT initialize_site_billing($1)', [id]);
    await db.query(`UPDATE billing SET plan_credits_available=0, legacy_credits_available=0,
      purchased_credits_available=0, plan_credit_period_end=now()+interval '1 day', account_balance=.001
      WHERE site_id=$1`, [id]);
    assert.deepEqual(await admit(id), {admitted:true, available:.001, required:.001});
  }
  // Two already-accepted generations, no partial debit. Use ledger amounts, not local pricing.
  const ids = [randomUUID(), randomUUID()];
  let required = .001;
  for (const id of ids) {
    const failed = await bill(site, id, '.04');
    assert.equal(failed.error, 'Insufficient credits');
    assert.equal(failed.available, .001);
    required = await value('SELECT ($1::numeric + $2::numeric)::float8 value', [required, failed.required]);
    assert.deepEqual(await admit(site), {admitted:false, available:.001, required});
  }
  assert.equal((await admit(other)).admitted, true);
  await bill(other, randomUUID(), null); // uncertain, not a confirmed insufficient deduction
  assert.equal((await admit(other)).admitted, true);
  await db.query(`INSERT INTO openrouter_generation_charges(event_id, site_id, amount, result, metadata)
    VALUES($1,$2,1,'{"error":"Insufficient credits"}',jsonb_build_object('harness_reservation_event',$3::text))`,
    [randomUUID(), other, randomUUID()]);
  assert.equal((await admit(other)).admitted, true); // reservation accounting must not be counted twice
  await db.query('UPDATE billing SET purchased_credits_available=.002, account_balance=-.001 WHERE site_id=$1', [other]);
  assert.equal((await admit(other)).admitted, true);
  await wallet(other, '-.0011');
  assert.equal((await admit(other)).admitted, false);
  await wallet(other, 'NaN');
  await assert.rejects(admit(other));
  await db.query('UPDATE billing SET account_balance=$2::numeric-.001 WHERE site_id=$1', [site,required]);
  assert.equal((await admit(site)).admitted, false);
  await wallet(site, required);
  assert.equal((await admit(site)).admitted, true);
  for (const id of ids) assert.equal((await bill(site, id, '.04')).success, true);
  assert.deepEqual(await admit(site), {admitted:true, available:.001, required:.001});
  await db.exec('SET ROLE service_role');
  assert.equal((await admit(site)).admitted, true);
  await assert.rejects(db.query('SELECT * FROM openrouter_generation_charges'), /permission denied/);
  await db.exec('RESET ROLE');
  for (const role of ['anon','authenticated']) {
    await db.exec(`SET ROLE ${role}`);
    await assert.rejects(admit(site), /permission denied/);
    await db.exec('RESET ROLE');
  }
} finally { await db.close(); }
