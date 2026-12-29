import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';

// No network or user database. Stand-ins for web-owned tables, RLS and live admission.
const db = new PGlite();
const [site, actor, instance, quote, branch] = Array.from({length:5}, () => randomUUID());
const proof = randomBytes(32).toString('hex');
const migration = new URL('../../../../supabase/migrations/20261227171000_assistant_drafts.sql',import.meta.url);
before(async () => {
  await db.exec(`
    create role authenticated; create role anon; create role service_role;
    create schema auth; create schema cron; create schema sales_contract_private;
    create schema recruitment_private; create schema screen_turn_private;
    create function cron.schedule(text,text,text) returns integer language sql as $$ select 1 $$;
    create function auth.uid() returns uuid language sql as $$ select '${actor}'::uuid $$;
    create table sites(id uuid,archived_at timestamptz);
    insert into sites values('${site}',null);
    create table remote_instances(id uuid primary key,site_id uuid,user_id uuid,is_archived boolean);
    insert into remote_instances values('${instance}','${site}','${actor}',false);
    create table instance_logs(id uuid,site_id uuid,user_id uuid,instance_id uuid,message text,log_type text default 'user_action',trusted_user_action boolean default true,created_at timestamptz default clock_timestamp());
    create table locations(id uuid,site_id uuid,is_active boolean,name text);
    insert into locations values('${branch}','${site}',true,'North');
    create table recruitment_private.openings(site_id uuid,slug text,payload jsonb);
    create function recruitment_change(uuid,jsonb) returns uuid language sql as $$
      insert into recruitment_private.openings values($1,$2->>'slug',$2) returning gen_random_uuid() $$;
    create function recruitment_private.authorize(uuid) returns void language plpgsql as $$ begin return; end $$;
    create function screen_turn_private.require_native_head(uuid,uuid,timestamptz,boolean) returns void language plpgsql as $$
      begin if not $4 then raise insufficient_privilege; end if; end $$;
    create function sales_contract_private.live_turn(uuid,uuid,uuid,text) returns boolean language sql as $$ select $4='${proof}' $$;
    create function site_user_has_effective_access(uuid,uuid) returns boolean language sql as $$ select true $$;
    create function current_user_has_site_location_restrictions(uuid) returns boolean language sql as $$ select false $$;
    create function user_can(uuid,text) returns boolean language sql as $$ select $2='insert' $$;
    create function sales_contract_access(uuid) returns boolean language sql as $$ select $1='${site}' $$;
    create function read_workspace_screen_scope(uuid) returns jsonb language sql as $$ select '{"blocked_screens":[]}'::jsonb $$;
    create table sales_contract_library(id uuid default gen_random_uuid(),site_id uuid,title text,body text,kind text,status text,
      revision int,clauses jsonb,paper_size text,signing_layout jsonb);
    insert into sales_contract_library(site_id,title,body,kind,status,revision,clauses,paper_size,signing_layout)
      values('${site}','Standard','First','template','approved',1,'[{"body":"Next"},{"body":"Old","custom":"Last"}]','Letter','[]');
    create table quotations(id uuid,site_id uuid,lead_id uuid,deal_id uuid,snapshot text);
    insert into quotations values('${quote}','${site}',gen_random_uuid(),null,repeat('a',64));
    create function sales_contract_author_quote(uuid,uuid) returns jsonb language sql as $$
      select jsonb_build_object('snapshot',snapshot) from public.quotations where site_id=$1 and id=$2 $$;
    create table sales_contracts(id uuid default gen_random_uuid(),revision int default 1,site_id uuid,title text,body text,status text,
      lead_id uuid,deal_id uuid,quotation_id uuid,paper_size text,signing_layout jsonb,renewal date,recipients text[] default '{}');
    create function contract_progress(uuid,uuid,integer) returns jsonb language sql as $$ select null::jsonb $$;
    alter table sales_contracts enable row level security;
    create policy limited on sales_contracts to authenticated using(site_id='${site}' and status='draft');
    grant usage on schema auth,sales_contract_private to authenticated;
    grant select on sales_contract_library,quotations,sales_contracts to authenticated;
    grant insert on sales_contracts to authenticated;
  `);
  await db.exec(await readFile(migration,'utf8'));
  for (const file of ['20261229031000_review_turn.sql','20261229031100_draft_intent.sql','20261229031400_record_intent.sql']) {
    await db.exec(await readFile(new URL(file,migration),'utf8'));
  }
  await db.exec(await readFile(new URL('20261227173100_assistant_contract_context.sql',migration),'utf8'));
});
after(async () => db.close());
async function turn(message) {
  // Do not collapse distinct turns onto one PGlite clock tick.
  await new Promise(resolve => setTimeout(resolve, 3));
  const action = randomUUID();
  await db.query('insert into instance_logs(id,site_id,user_id,instance_id,message) values($1,$2,$3,$4,$5)',[action,site,actor,instance,message]);
  return action;
}
const call = (tool,input,action,owner=proof) => db.transaction(async tx => {
  await tx.exec('set local role authenticated');
  const query = 'select public.assistant_create_draft($1,$2,$3,$4,$5,$6::jsonb) result';
  return (await tx.query(query,[site,instance,action,owner,tool,JSON.stringify(input)])).rows[0].result;
});
const apply = {action:'create_draft',apply:true};
const context = (tool,input,owner=proof) => db.transaction(async tx => {
  await tx.exec('set local role authenticated');
  const query='select public.assistant_contract_context($1,$2,$3,$4,$5,$6::jsonb) result';
  return (await tx.query(query,[site,instance,randomUUID(),owner,tool,JSON.stringify(input)])).rows[0].result;
});

test('context reads filter by tenant, approval, revision and quotation without returning content',async()=>{
  const id=randomUUID(), otherQuote=randomUUID();
  await db.query(`insert into sales_contracts(id,site_id,quotation_id,title,body,status,signing_layout)
    values($1,$2,$3,'Private title','{{private}}','draft','[{}]')`,[id,site,otherQuote]);
  await db.exec(`insert into sales_contract_library(site_id,title,body,kind,status,revision) values
    ('${site}','Support','secret','template','approved',1),('${site}','Support','secret','template','approved',2),
    ('${site}','Support draft','secret','template','draft',1),('${site}','Support clause','secret','clause','approved',1),
    (gen_random_uuid(),'Support elsewhere','secret','template','approved',1)`);
  const templates={action:'templates',search:'SUPPORT'};
  const options=await context('sales_contract_draft',templates);
  assert.deepEqual(options.rows.sort((a,b)=>a.revision-b.revision),[1,2].map(revision=>({title:'Support',revision,ambiguous:true})));
  await assert.rejects(context('sales_contract_draft',templates,randomBytes(32).toString('hex')));
  await assert.rejects(context('sales_contract_draft',{...templates,site_id:site}));
  await assert.rejects(context('sales_contract_draft',{...templates,offset:'0'}));
  const input={action:'prepare_send',id,revision:1};
  assert.deepEqual(await context('sales_contract_review',input),{id,revision:1,status:'draft',signing:null,empty_body:false,
    unresolved:true,recipients:0,roles:1,invalid_recipient:false});
  await assert.rejects(context('sales_contract_review',{...input,revision:2}));
  await assert.rejects(context('sales_contract_review',{...input,action:'send'}));
  assert.deepEqual(await context('sales_contracts',{action:'for_quote',quotation_id:otherQuote}),{
    rows:[{id,revision:1,status:'draft',renewal:null,has_quote:true,has_subscription:false,signing:null}],more:false});
  assert.deepEqual(await context('sales_contracts',{action:'for_quote',quotation_id:randomUUID()}),{rows:[],more:false});
  await db.query('delete from sales_contracts where id=$1',[id]);
});
test('a job stays unpublished, and consent is scoped, single use and time limited',async()=>{
  const tool='hr_jobs';
  const job={action:'create_draft',slug:'support',branch:'North',capacity:1,title:'Support',location:'Remote',department:'Care',description:'Help'};
  const a=await turn('Prepare');
  await assert.rejects(call(tool,{...job,internal:true},a));
  await assert.rejects(call(tool,job,a,randomBytes(32).toString('hex')));
  await call(tool,job,a);
  await db.exec("update sales_contract_private.assistant_drafts set issued=now()-interval '11 minutes'");
  await assert.rejects(call(tool,apply,await turn('Guárdala')));
  const next=await turn('Prepara otra');
  await call(tool,job,next);
  await assert.rejects(call(tool,apply,a));
  await assert.rejects(call(tool,apply,next));
  const b=await turn('Sí, adelante');
  await assert.rejects(call('sales_contract_draft',apply,b));
  assert.equal((await db.query('select * from recruitment_private.openings')).rows.length,0);
  assert.deepEqual(await call(tool,apply,b),{saved:true});
  await assert.rejects(call(tool,apply,b));
  assert.deepEqual((await db.query('select payload from recruitment_private.openings')).rows,
    [{payload:{...job,action:'job',branch,internal:false}}]);
});
test('draft uses pinned quote, template revision, layout and clauses under invoker permissions',async()=>{
  const tool='sales_contract_draft';
  const input={action:'create_draft',template:'Standard',quotation_id:quote};
  const preview=async()=>{
    await call(tool,input,await turn('Draft'));
    return turn('Sí, adelante');
  };
  await assert.rejects(call(tool,{...input,body:'Not approved'},await turn('Draft')));
  const changed=await preview();
  await db.exec('update sales_contract_library set revision=2');
  await assert.rejects(call(tool,apply,changed));
  const stale=await preview();
  await db.exec("update quotations set snapshot=repeat('b',64)");
  await assert.rejects(call(tool,apply,stale));
  const allowed=await preview();
  await db.exec('revoke insert on sales_contracts from authenticated');
  await assert.rejects(call(tool,apply,allowed),{code:'42501'});
  await db.exec('grant insert on sales_contracts to authenticated');
  const {id,revision}=await call(tool,apply,allowed);
  assert.equal(revision,1);
  assert.deepEqual((await db.query('select id,status,body,paper_size from sales_contracts')).rows,
    [{id,status:'draft',body:'First\n\nNext\n\nLast',paper_size:'Letter'}]);
  await assert.rejects(call(tool,apply,allowed));
});
test('explicit save creates an unpublished vacancy immediately, without a second message',async()=>{
  const input={action:'create_draft',save:true,slug:'sales',branch:'North',capacity:1,title:'Sales',location:'Remote',department:'Sales',description:'Sell'};
  const id=await turn('Crea y guarda la vacante');
  assert.deepEqual(await call('hr_jobs',input,id),{saved:true});
  await assert.rejects(call('hr_jobs',input,id));
  await assert.rejects(call('hr_jobs',apply,await turn('Dale')));
});
test('direct commercial save cannot duplicate a quote draft in one turn',async()=>{
  const id=await turn('Guarda un borrador de contrato');
  const input={action:'create_draft',save:true,quotation_id:quote,template:'Standard'};
  const saved=await call('sales_contract_draft',input,id);
  assert.equal(saved.revision,1);
  await assert.rejects(call('sales_contract_draft',input,id),{code:'23505'});
});
test('trash binds one exact set to the next authenticated turn and consumes it once',async()=>{
  await db.exec(`create function public.assistant_trash_record(uuid,uuid) returns jsonb language sql as $$ select jsonb_build_object('id',$2) $$`);
  const trash=(id,ids,apply)=>db.transaction(async tx=>{
    await tx.exec('set local role authenticated');
    return (await tx.query('select assistant_review_record_trash($1,$2,$3,$4,$5,$6) result',[site,instance,id,proof,ids,apply])).rows[0].result;
  });
  const ids=[randomUUID(),randomUUID()];
  const a=await turn('Mueve estos dos a la papelera');
  assert.deepEqual(await trash(a,ids,false),{review_count:2});
  await assert.rejects(trash(a,ids,true));
  const b=await turn('Sí, ambos');
  await assert.rejects(trash(b,[ids[0]],true));
  assert.deepEqual(await trash(b,ids,true),ids.map(id=>({id})));
  await assert.rejects(trash(b,ids,true));
  await trash(b,ids,false);
  await turn('No, cancela');
  await assert.rejects(trash(await turn('Otra cosa'),ids,true));
});
