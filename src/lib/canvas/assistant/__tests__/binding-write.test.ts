import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { delegatedStore } from '../store';
import { parseSubmission } from '../contract';
import { executionOwner } from '../outcome';
import { ScreenSession } from '../session';

// Exercise the production session, mirrored parser/core, user SDK and fixed attester transport.
// Only HTTP is replaced; never load Next/.env, connect to a project or contact a provider.
jest.mock('server-only', () => ({}));
const origin = 'https://project.example.invalid';
const actor = randomUUID(), site = randomUUID(), instance = randomUUID(), canvas = randomUUID(), asset = randomUUID();
const jwt = (role: string, exp = Math.floor(Date.now()/1000) + 600) => [
  Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url'),
  Buffer.from(JSON.stringify({ role, exp, ...(role === 'authenticated' && { sub: actor }) })).toString('base64url'),
  randomBytes(32).toString('base64url'),
].join('.');
const user = jwt('authenticated');
const hash = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const original = `<!doctype html><title>Clip 💬</title><main class="cv-stage" data-cv-runtime="1" data-width="800" data-height="600" data-duration-ms="10000"><div class="cv-layer cv-video" data-layer-id="clip" data-in="0" data-out="7000" data-media-offset-ms="200" data-asset-id="${asset}"></div></main>`;
const patch = {action:'patch', canvas_id:canvas, expected_version:1, changes:[{old_text:'data-in="0"',new_text:'data-in="400"'}]};
const finalHtml = original.replace(patch.changes[0].old_text, patch.changes[0].new_text);
const inputHash = randomBytes(32).toString('hex'); // DB hash of validated jsonb, not JS JSON.stringify
const challenge = (html = finalHtml) => ({binding_required:{html, sha256:hash(html), input_hash:inputHash}});
const receipt = {saved:true,changed:true,canvas_id:canvas,version:2,editor_path:`/canvas/${canvas}?version=2`};
const json = (data:unknown) => Response.json(data);
let savedEnv: NodeJS.ProcessEnv;
beforeEach(()=>{
  savedEnv=process.env;
  process.env={...savedEnv, ENCRYPTION_KEY:randomBytes(32).toString('hex'), NEXT_PUBLIC_SUPABASE_URL:origin,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:`sb_publishable_${randomBytes(18).toString('hex')}`,
    CANVAS_BINDING_ATTESTATION_ENABLED:'true', CANVAS_SOURCE_ATTESTER_JWT:jwt('canvas_source_attester')};
  delete process.env.SUPABASE_URL;
});
afterEach(()=>{process.env=savedEnv;jest.restoreAllMocks();});

type Call = {name:string; body?:string; headers:Headers; method:string; url:string; options:RequestInit};
it('checks only the immediately preceding protected failure with the live user delegation',async()=>{
  const current={id:randomUUID(),user_id:actor,status:'running'};
  const prior={id:randomUUID(),user_id:actor,status:'failed',protected:'true',fingerprint:hash('fixture')};
  let rows:unknown[]=[current,prior];
  const requests:URL[]=[];
  jest.spyOn(global,'fetch').mockImplementation(async input=>{
    const url=new URL(String(input));
    if(url.origin!==origin)throw Error('Unexpected destination');
    if(url.pathname==='/auth/v1/user')return json({id:actor,role:'authenticated',is_anonymous:false});
    requests.push(url);return json(rows);
  });
  const store=await delegatedStore(new Request('https://api.example.invalid/screen',{headers:{authorization:`Bearer ${user}`}}));
  const read=()=>store.previousAttempt!(site,instance,current.id);
  expect(await read()).toEqual({id:prior.id,fingerprint:prior.fingerprint});
  expect(requests[0].pathname).toEqual('/rest/v1/instance_logs');
  expect(Object.fromEntries(requests[0].searchParams)).toMatchObject({site_id:`eq.${site}`,instance_id:`eq.${instance}`,
    log_type:'eq.user_action',trusted_user_action:'eq.true',order:'created_at.desc,id.desc',limit:'2'});
  for(const change of [{user_id:randomUUID()},{status:'completed'},{status:'paused'},{protected:'false'},{fingerprint:null}]){
    rows=[current,{...prior,...change}];expect(await read()).toBeUndefined();
  }
  rows=[{...current,id:randomUUID()},prior];expect(await read()).toBeUndefined();
});

async function open(collection=false){
  const submission=parseSubmission({site_id:site,request_id:randomUUID(),message:'Edit clip',...(collection?
    {collection_context:{schema_version:1,screen_key:'canvases'}}:
    {screen_context:{schema_version:1,screen_key:'canvases',resource:{kind:'canvas',id:canvas,version:1},selection:[],view:{mode:'source'}}})});
  const state={status:'running',instance_id:instance,node_id:null,receipt:null,fingerprint:submission.fingerprint};
  const scope={actor_id:actor,site_id:site,role:'owner',blocked_screens:[],location_restricted:false,canvas_features:{editor:true,assistant:true,media:false}};
  const caps={insert:true,update:true};
  const row={canvas_id:canvas,version:1,head_version:1,html:original,sha256:hash(original),bytes:Buffer.byteLength(original),
    runtime_version:'1',duration_ms:10000,archived_at:null,permissions:{update:true}};
  const write = jest.fn<unknown, []>().mockReturnValueOnce(challenge()).mockReturnValue(receipt);
  const attest = jest.fn<Response, []>(()=>json(true));
  const calls:Call[]=[];
  jest.spyOn(global,'fetch').mockImplementation(async(input,options={})=>{
    const url=new URL(String(input)), name=url.pathname.split('/').pop()!, headers=new Headers(options.headers);
    calls.push({url:url.href,name,headers,method:options.method??'GET',body:typeof options.body==='string'?options.body:undefined,options});
    if(url.origin!==origin || url.search) throw Error('Unexpected HTTP destination.');
    if(url.pathname==='/auth/v1/user') return json({id:actor,role:'authenticated',is_anonymous:false});
    if(url.pathname!==`/rest/v1/rpc/${name}` || options.method!=='POST') throw Error('Unexpected HTTP route.');
    switch(name){
      case 'inspect_screen_turn': return json(state);
      case 'read_workspace_screen_scope': return json(scope);
      case 'canvas_snapshot': return json(row);
      case 'canvas_collection': return json({permissions:caps});
      case 'write_screen_canvas': return json(write());
      case 'canvas_attest_bindings': return attest();
      default: throw Error('Unexpected RPC.');
    }
  });
  const store=await delegatedStore(new Request('https://api.example.invalid/screen',{headers:{authorization:`Bearer ${user}`}}));
  const session=new ScreenSession(store,submission,instance);
  if(!collection) await session.read({canvas_id:canvas,version:1});
  return {session,store,submission,state,scope,row,caps,write,attest,calls};
}

it('attests the exact DB-expanded patch; only the verified user can redispatch the original step and owner',async()=>{
  const h=await open();
  await expect(h.session.write(patch)).resolves.toEqual(receipt);
  const flow=h.calls.filter(c=>c.name==='write_screen_canvas'||c.name==='canvas_attest_bindings');
  expect(flow.map(c=>c.name)).toEqual(['write_screen_canvas','canvas_attest_bindings','write_screen_canvas']);
  const [prepare,attest,commit]=flow, args=JSON.parse(prepare.body!);
  expect(args).toEqual({p_site_id:site,p_request_id:h.submission.request_id,p_step:1,p_operation_id:expect.stringMatching(/^[a-f0-9-]{36}$/),
    p_command:patch,p_owner:executionOwner(h.store,h.submission)});
  expect(commit.body===prepare.body).toBe(true);
  expect(JSON.parse(attest.body!)).toEqual({p_actor:actor,p_site_id:site,p_operation_id:args.p_operation_id,
    p_digest:hash(finalHtml),p_input_hash:inputHash,p_bindings:[{layer:'clip',kind:'video',id:asset,a:400,b:7000,o:200}]});
  expect(attest.url).toBe(origin+'/rest/v1/rpc/canvas_attest_bindings');
  expect(attest.options).toMatchObject({method:'POST',credentials:'omit',redirect:'error',cache:'no-store'});
  for(const c of h.calls){
    const token=c===attest?process.env.CANVAS_SOURCE_ATTESTER_JWT:user;
    expect(c.headers.get('authorization')===`Bearer ${token}`).toBe(true);
    expect(c.headers.get('apikey')===process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY).toBe(true);
  }
});

it('attests null only for an invalid binding, then reports the journal denial without HTML or DB diagnostics',async()=>{
  const h=await open(true), html='<div data-asset-id="not-an-id">private contents</div>';
  h.write.mockReset().mockReturnValueOnce(challenge(html)).mockReturnValue({error:{code:'invalid_binding',message:html}});
  const cmd={action:'create',title:'New',html};
  await expect(h.session.write(cmd)).rejects.toMatchObject({code:'invalid_binding',message:'Cannot bind this source. Check marked layers for ambiguous HTML, unsupported markers, duplicate IDs or invalid clip timing.'});
  expect(JSON.parse(h.calls.find(c=>c.name==='canvas_attest_bindings')!.body!).p_bindings).toBeNull();
  expect(h.write).toHaveBeenCalledTimes(2);
  expect(h.attest).toHaveBeenCalledTimes(1);
  await expect(h.session.write(cmd)).rejects.toMatchObject({code:'forbidden'});
});

it('returns a terminal/replayed receipt on the first RPC without requiring an attester',async()=>{
  const h=await open();delete process.env.CANVAS_SOURCE_ATTESTER_JWT;
  h.write.mockReset().mockReturnValue({...receipt,replayed:true});
  await expect(h.session.write(patch)).resolves.toEqual(receipt);
  expect(h.write).toHaveBeenCalledTimes(1);expect(h.attest).not.toHaveBeenCalled();
});

it('does not treat a repeated prepare as a receipt or as permission for another attestation',async()=>{
  const h=await open();h.write.mockReset().mockReturnValue(challenge());
  await expect(h.session.write(patch)).rejects.toMatchObject({code:'unavailable'});
  expect(h.write).toHaveBeenCalledTimes(2);expect(h.attest).toHaveBeenCalledTimes(1);
  await expect(h.session.write(patch)).rejects.toMatchObject({code:'forbidden'});
  expect(h.write).toHaveBeenCalledTimes(2);
});

it.each([
  ['missing envelope fields',{binding_required:{}}],
  ['wrong source digest',{binding_required:{...challenge().binding_required,sha256:hash(original)}}],
  ['bad command hash',{binding_required:{...challenge().binding_required,input_hash:'invalid'}}],
  ['non-UTF8 payload',challenge('\uD800')],
  ['caller-supplied attestation parameters',{binding_required:{...challenge().binding_required,p_actor:randomUUID()}}],
  ['saved receipt mixed with a challenge',{...receipt,...challenge()}],
])('refuses a malformed prepare (%s) before privileged HTTP',async(_label,value)=>{
  const h=await open();h.write.mockReset().mockReturnValue(value);
  await expect(h.session.write(patch)).rejects.toMatchObject({code:'unavailable'});
  expect(h.attest).not.toHaveBeenCalled();expect(h.write).toHaveBeenCalledTimes(1);
});

it.each(['actor','site','terminal'] as const)('checks the admitted %s again before sending a verdict',async(change)=>{
  const h=await open();h.write.mockReset().mockImplementation(()=>{
    if(change==='terminal') h.state.status='completed';
    else if(change==='actor') h.scope.actor_id=randomUUID();
    else h.scope.site_id=randomUUID();
    return challenge();
  });
  await expect(h.session.write(patch)).rejects.toThrow();
  expect(h.write).toHaveBeenCalledTimes(1);expect(h.attest).not.toHaveBeenCalled();
});

it('checks the bound head again after attestation; never rebases or creates a new operation',async()=>{
  const h=await open();h.attest.mockImplementation(()=>{h.row.head_version++;return json(true);});
  await expect(h.session.write(patch)).rejects.toMatchObject({code:'version_conflict',currentVersion:2});
  expect(h.write).toHaveBeenCalledTimes(1);expect(h.attest).toHaveBeenCalledTimes(1);
});

it('requires the specific collection capability at commit, not just discovery of some writer',async()=>{
  const h=await open(true), cmd={action:'create',title:'Clip',html:finalHtml};
  h.attest.mockImplementation(()=>{h.caps.insert=false;return json(true);}); // update remains available
  await expect(h.session.write(cmd)).rejects.toThrow();
  expect(h.write).toHaveBeenCalledTimes(1);expect(h.attest).toHaveBeenCalledTimes(1);
});

it.each(['false','malformed','oversized','lost response'] as const)('does not retry if the attestation is stale or unconfirmed (%s)',async(mode)=>{
  const h=await open();h.attest.mockImplementation(()=>{
    if(mode==='lost response') throw Error(finalHtml);
    return json(mode==='false'?false:mode==='oversized'?'x'.repeat(256):{ok:true});
  });
  await expect(h.session.write(patch)).rejects.toMatchObject({code:'unavailable',message:'Screen assistant is unavailable.'});
  expect(h.write).toHaveBeenCalledTimes(1);expect(h.attest).toHaveBeenCalledTimes(1);
});

it('keeps an unconfirmed final dispatch unknown; no replacement step, op or transport retry',async()=>{
  const h=await open();h.write.mockReset().mockReturnValueOnce(challenge()).mockImplementation(()=>{throw Error('Response lost.');});
  await expect(h.session.write(patch)).rejects.toMatchObject({code:'unknown_outcome'});
  await expect(h.session.write(patch)).rejects.toMatchObject({code:'forbidden'});
  expect(h.write).toHaveBeenCalledTimes(2);expect(h.attest).toHaveBeenCalledTimes(1);
});

it('does not let model parameters supply a verdict, identity or operation',async()=>{
  const h=await open();
  for(const extra of [{p_bindings:[]},{binding_required:challenge().binding_required},{p_actor:actor},{p_operation_id:randomUUID()},{p_owner:randomUUID()}]){
    await expect(h.session.write({...patch,...extra})).rejects.toMatchObject({code:'invalid_input'});
  }
  expect(h.write).not.toHaveBeenCalled();expect(h.attest).not.toHaveBeenCalled();
});

