// Invoked only from the disposable canonical PostgreSQL runner. Compile the
// actual deterministic workflow and its server step. No HTTP, .env, provider,
// developer database or cron; the worker body uses synthetic checkpoints.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { build } from 'esbuild';
import { createNodeModuleErrorPlugin, createPseudoPackagePlugin, createSwcPlugin } from '@workflow/builders';
import { createLocalWorld } from '@workflow/world-local';
import { getQueueTopicPrefix } from '@workflow/world';

const root=fileURLToPath(new URL('../../',import.meta.url));
const base='./src/app/api/cron/requirements-apps';
const workflowId=`workflow//${base}/workflow//runCronAppsWorkflow`;
const stepId=`step//${base}/agent-step//executeRequirementCycle`;
const sdk=file=>import(new URL(`../../node_modules/@workflow/core/dist/${file}.js`,import.meta.url));

async function bundles() {
  const common={absWorkingDir:root,write:false,bundle:true,tsconfig:'./tsconfig.json',target:'es2022',logLevel:'silent'};
  const compiled=await build({...common,entryPoints:[`${base}/workflow.ts`],platform:'neutral',format:'cjs',
    conditions:['workflow'],mainFields:['module','main'],banner:{js:'globalThis.__private_workflows = new Map();'},
    plugins:[createPseudoPackagePlugin(),createSwcPlugin({mode:'workflow',projectRoot:root}),createNodeModuleErrorPlugin()]});
  const code=compiled.outputFiles[0].text;
  assert.ok(code.includes(workflowId) && code.includes(stepId));
  const bindings=new Map([
    ['@/lib/database/supabase-client','export const supabaseAdmin={rpc:globalThis.__localRA.rpc}'],
    ['@/app/api/robots/instance/assistant/requirement-runtime','export const runRequirementCycle=globalThis.__localRA.cycle'],
  ]);
  const worker=await build({...common,entryPoints:[`${base}/agent-step.ts`],platform:'node',format:'esm',metafile:true,
    define:{'process.env':JSON.stringify({NODE_ENV:'production',VERCEL_ENV:'production',
      ASSISTANT_LIVE_FEATURES:'handoff',CRON_MAX_CONCURRENT_REQUIREMENT_RUNS:'2'})},
    plugins:[{name:'disposable-boundaries',setup(builder){
      builder.onResolve({filter:/^@\//},({path})=>bindings.has(path)?{path,namespace:'offline'}:undefined);
      builder.onLoad({filter:/.*/,namespace:'offline'},({path})=>({contents:bindings.get(path)}));
    }}]});
  for (const key of bindings.keys()) assert.ok(Object.hasOwn(worker.metafile.inputs,`offline:${key}`));
  const module=await import(`data:text/javascript;base64,${Buffer.from(worker.outputFiles[0].text).toString('base64')}`);
  assert.equal(module.executeRequirementCycle.maxRetries,0);
  return {code,step:module.executeRequirementCycle};
}

async function until(predicate) {
  const deadline=Date.now()+15000;
  while(!await predicate()) {
    if(Date.now()>deadline) throw Error('Local Workflow did not advance');
    await wait(20);
  }
}

// Exercise the previous release's actual server step against the old admission.
// Do not route a new-format queue message to a worker that cannot interpret it.
async function staleWriter(admission,sql,quote) {
  const previous='77846cea4be510fb6925d105c7bb5721fab82350';
  const source=execFileSync('git',['show',`${previous}:${base.slice(2)}/agent-step.ts`],{cwd:root,encoding:'utf8'});
  const compiled=await build({stdin:{contents:source,loader:'ts'},write:false,bundle:true,platform:'node',format:'esm',
    plugins:[{name:'prior-admission',setup(builder){
      builder.onResolve({filter:/^@\/app\/api\/robots\/instance\/assistant\/requirement-runtime$/},args=>({path:args.path,namespace:'prior'}));
      builder.onLoad({filter:/.*/,namespace:'prior'},()=>({contents:'export const runRequirementCycle=globalThis.__localRA.stale'}));
    }}]});
  const before=()=>sql(`SELECT jsonb_build_array(r.cron_lock_run_id,r.cron_lock_expires_at,s.snapshot,
    (SELECT count(*) FROM credit_transactions)) FROM requirements r,harness_sessions s
    WHERE r.id='${admission.requirementId}' AND s.id='${admission.sessionId}'`);
  const evidence=before();
  globalThis.__localRA.stale=async run=>{
    assert.equal(sql(`SELECT assert_agent_requirement_run('${run.requirementId}',${quote(run.runId)},1,'${run.sessionId}')`),'f');
    assert.equal(sql(`SELECT finish_agent_requirement_cycle('${run.requirementId}',${quote(run.runId)},1,'${run.sessionId}',
      'completed','','Late worker')`),'f');
    return 'denied';
  };
  const legacy=await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
  assert.equal(await legacy.executeRequirementCycle(admission),'denied');
  assert.equal(before(),evidence);
}

export async function rehearseWorkflow(sql,admission,snapshot) {
  const {requirementId:req,siteId:site,userId:user,sessionId:session}=admission;
  const directory=mkdtempSync('/tmp/aa-world-');
  let world, lost=false,deliveries=0;
  const times=[],permits=[];
  const open=()=>createLocalWorld({dataDir:directory,baseUrl:'http://127.0.0.1:1',recoverActiveRuns:true});
  const quote=value=>value===null?'NULL':`'${String(value).replaceAll("'","''")}'`;
  try {
    globalThis.__localRA={
      async rpc(name,p) {
        assert.equal(name,'transfer_requirement_checkpoint');
        const args=[p.p_requirement_id,p.p_run_id,p.p_generation,p.p_session_id,p.p_site_id,p.p_user_id,
          p.p_instance_id,p.p_mode,p.p_version,p.p_capacity];
        const data=JSON.parse(sql(`SELECT transfer_requirement_checkpoint(${args.map(quote).join(',')})`));
        permits.push(data.state);
        return {data,error:null};
      },
      async cycle(run,offer) {
        times.push(performance.now());
        assert.equal(typeof offer,'function');
        assert.deepEqual({...run,runId:admission.runId},admission);
        const lease=randomUUID();
        assert.equal(sql(`SELECT assert_agent_requirement_run('${req}',${quote(run.runId)},1,'${session}')`),'t');
        const state=JSON.parse(sql(`SELECT claim_harness_session('${session}','${site}','${lease}',300)`));
        assert.equal(state.version,times.length*2-1);
        assert.equal(state.turns,times.length-1);
        const done=times.length===24;
        state.turns++;
        state.messages.push({role:'assistant',content:`Synthetic observation ${state.turns}`});
        if(done) state.status='completed';
        const saved=JSON.parse(sql(`SELECT save_harness_session('${session}','${site}','${lease}',
          ${quote(JSON.stringify(state))})`));
        assert.equal(saved.version,times.length*2);
        assert.equal(sql(`SELECT release_harness_session('${session}','${site}','${lease}')`),'t');
        if(!done) await offer(saved.version);
        else assert.equal(sql(`SELECT finish_agent_requirement_cycle('${req}',${quote(run.runId)},1,'${session}',
          'completed','','Offline receipt')`),'t');
        return {reqId:req,sessionId:session,status:done?'completed':'running'};
      },
    };
    const {code,step}=await bundles();
    const {setWorld}=await sdk('runtime/world');
    const {setPortResolverForTesting}=await sdk('runtime/get-port-lazy');
    setPortResolverForTesting(async()=>1);
    world=open();
    setWorld(world);
    const {start,workflowEntrypoint,stepEntrypoint,getRun}=await import('@workflow/core/runtime');
    const {registerStepFunction}=await import('@workflow/core/private');
    registerStepFunction(stepId,step);
    function handlers(drop) {
      setWorld(world);
      const orchestrate=workflowEntrypoint(code);
      world.registerHandler(getQueueTopicPrefix('step'),async request=>{
        deliveries++;
        return stepEntrypoint(request);
      });
      world.registerHandler(getQueueTopicPrefix('workflow'),async request=>{
        // Lose one wake-up after the completed step has been persisted. Do
        // not regenerate any SDK event; recovery must use its own journal.
        if(drop && times.length===7) { lost=true; return new Response(null,{status:204}); }
        return orchestrate(request);
      });
    }
    handlers(true);
    await world.start();
    sql(`INSERT INTO harness_sessions(id,site_id,user_id,snapshot) VALUES('${session}','${site}','${user}',
      ${quote(JSON.stringify(snapshot))})`);
    const run=await start({workflowId},[admission],{world});
    await until(()=>lost);
    assert.equal(await run.status,'running');
    assert.equal(times.length,7);
    await world.close();
    await staleWriter(admission,sql,quote);
    world=open();
    handlers(false);
    await world.start();
    const restored=getRun(run.runId);
    await until(async()=>['completed','failed','cancelled'].includes(await restored.status));
    assert.equal((await restored.returnValue).status,'completed');
    assert.equal(deliveries,24);
    assert.equal(times.length,24);
    const completed=JSON.parse(sql(`SELECT snapshot FROM harness_sessions WHERE id='${session}'`));
    assert.equal(completed.status,'completed');
    assert.deepEqual(completed.messages.map(m=>m.content),Array.from({length:24},(_,i)=>`Synthetic observation ${i+1}`));
    assert.deepEqual(permits,['acquired',...Array.from({length:23},()=>['offered','acquired']).flat()]);
    assert.equal(sql(`SELECT stage FROM requirement_status WHERE requirement_id='${req}'`),'on-review');
    assert.equal(sql(`SELECT count(*) FROM requirements WHERE id='${req}' AND cron_lock_active`),'0');
    const gaps=times.slice(1).map((t,i)=>Math.round(t-times[i])).sort((a,b)=>a-b);
    console.log(`PASS: Workflow local SDK, 24 steps, lost wake-up and restart, 0 continuation ticks, inter-step ms p50=${gaps[11]} max=${gaps.at(-1)}`);
  } finally {
    await world?.close();
    delete globalThis.__localRA;
    rmSync(directory,{recursive:true,force:true});
  }
}