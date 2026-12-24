import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { freshPostgres, postgresBinDirectory } from '@/lib/procurement/__tests__/fixtures/workflow-postgres';

it('A9: the ledger and search permit commit together; races, lost replies and rolled-back debits', async () => {
  const db=freshPostgres();
  try {
    const site=randomUUID(), requirement=randomUUID(), session=randomUUID();
    const operation=randomBytes(32).toString('hex');
    db.query(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
      CREATE TABLE requirements(id uuid,site_id uuid,budget numeric);
      CREATE TABLE harness_sessions(id uuid,site_id uuid,snapshot jsonb,lease_owner text,lease_expires_at timestamptz);
      CREATE TABLE harness_model_credit_reservations(requirement_id uuid, state text);
      CREATE TABLE credit_transactions(site_id uuid, amount numeric, metadata jsonb);
      CREATE FUNCTION assert_agent_requirement_run(uuid,text,integer,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $2='owned' $$;
      CREATE FUNCTION requirement_budget_observation(uuid) RETURNS jsonb LANGUAGE sql AS $$
        SELECT jsonb_build_object('spent_usd',0,'pending_model_reservations',0,'budget_usd',budget) FROM public.requirements WHERE id=$1 $$;
      CREATE FUNCTION deduct_credits(uuid,numeric,text,text,jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO public.credit_transactions VALUES($1,-$2,$5);
        IF $4='abort' THEN RAISE EXCEPTION 'Lost transaction'; END IF;
        RETURN '{"success":true}'::jsonb; END $$;
      INSERT INTO requirements VALUES('${requirement}','${site}',0.05);
      INSERT INTO harness_sessions VALUES('${session}','${site}',
        '{"request":{"requirementId":"${requirement}"},"status":"running"}','worker',now()+interval '1 hour');`);
    db.migrate('20261223210000_requirement_operation_budget.sql');
    db.migrate('20261224003000_assistant_search_receipts.sql');
    const socket=db.query('SHOW unix_socket_directories');
    const psql=join(postgresBinDirectory(),'psql');
    const run=async(sql:string)=>JSON.parse((await promisify(execFile)(psql,['-XqAt','-h',socket,'-U','postgres','-d','postgres',
      '-v','ON_ERROR_STOP=1','-c',`SET ROLE service_role; ${sql}`],
      {env:{NODE_ENV:'test',PATH:process.env.PATH,HOME:socket,LC_ALL:'C'},timeout:5000})).stdout);
    const pay=(owner='NULL,NULL,NULL,NULL',label='search')=>`SELECT admit_assistant_search_charge('${site}','${operation}',
      0.1,'web_search','${label}','{"query_sha256":"${'a'.repeat(64)}","query":"Never store this"}',${owner});`;
    expect(db.result(`SET ROLE authenticated; ${pay()}`).status).not.toBe(0);
    expect(db.result(pay(undefined,'abort')).status).not.toBe(0);
    const owned=`'${requirement}','${session}','owned',1`;
    expect(await run(pay(owned))).toMatchObject({admitted:false,success:false,state:'requirement_budget_insufficient',required:0.1});
    expect(db.query('SELECT count(*) FROM assistant_billing_private.search_receipts')).toBe('0');
    expect(db.query('SELECT count(*) FROM credit_transactions')).toBe('0');
    db.query('UPDATE requirements SET budget=0.1');
    const responses=await Promise.all([run(pay(owned)),run(pay(owned))]);
    expect(responses.filter(r=>r.admitted)).toHaveLength(1);
    expect(await run(pay(owned))).toMatchObject({admitted:false,success:false,state:'already_debited'});
    expect(db.query('SELECT count(*) FROM credit_transactions')).toBe('1');
    const metadata=db.query('SELECT metadata FROM credit_transactions');
    expect(metadata).not.toContain('Never store this');
    expect(JSON.parse(metadata)).toMatchObject({requirement_id:requirement,assistant_operation:operation});
    expect(await run(pay().replace(operation,randomBytes(32).toString('hex')))).toMatchObject({admitted:true,success:true});
    expect(db.query('SELECT count(*) FROM credit_transactions')).toBe('2');
  } finally { db.stop(); }
},20000);