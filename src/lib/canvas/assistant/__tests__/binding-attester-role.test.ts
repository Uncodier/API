import {randomBytes,randomUUID} from 'node:crypto';
import {attestScreenBindings} from '../../media/attest-bindings';
import type {BindingAttestation} from '../../media/binding-challenge';
import {delegatedStore} from '../store';

jest.mock('server-only',()=>({}));
const origin='https://project.example.invalid';
const args:BindingAttestation={p_actor:randomUUID(),p_site_id:randomUUID(),p_operation_id:randomUUID(),
  p_input_hash:randomBytes(32).toString('hex'),p_digest:randomBytes(32).toString('hex'),p_bindings:[]};
const jwt=(role:string,exp:unknown=Math.floor(Date.now()/1000)+600)=>[
  Buffer.from(JSON.stringify({alg:'HS256'})).toString('base64url'), Buffer.from(JSON.stringify({role,exp})).toString('base64url'), randomBytes(32).toString('base64url'),
].join('.');
const send=(userProject=origin)=>attestScreenBindings(args,userProject,new AbortController().signal);
let savedEnv:NodeJS.ProcessEnv;
beforeEach(()=>{
  savedEnv=process.env;process.env={...savedEnv,CANVAS_BINDING_ATTESTATION_ENABLED:'true',CANVAS_SOURCE_ATTESTER_JWT:jwt('canvas_source_attester'),NEXT_PUBLIC_SUPABASE_URL:origin,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:`sb_publishable_${randomBytes(18).toString('hex')}`};
  delete process.env.SUPABASE_URL;
  jest.spyOn(global,'fetch').mockImplementation(async()=>Response.json(true));
});
afterEach(()=>{process.env=savedEnv;jest.restoreAllMocks();});

it.each(['service_role','authenticated','anon','canvas_media_worker'])('never sends a %s bearer to attest',async(role)=>{
  process.env.CANVAS_SOURCE_ATTESTER_JWT=jwt(role);
  expect(await send()).toBe(false);expect(fetch).not.toHaveBeenCalled();
});
it.each(['canvas_source_attester','canvas_media_worker','service_role'])('does not admit the %s identity as a user writer',async(role)=>{
  const req=new Request('https://api.example.invalid/screen',{headers:{authorization:`Bearer ${jwt(role)}`}});
  await expect(delegatedStore(req)).rejects.toMatchObject({code:'unauthorized'});expect(fetch).not.toHaveBeenCalled();
});
it.each([0,null,'never'])('denies expired or missing expiry (%p)',async(exp)=>{
  process.env.CANVAS_SOURCE_ATTESTER_JWT=jwt('canvas_source_attester',exp);
  expect(await send()).toBe(false);expect(fetch).not.toHaveBeenCalled();
});
it('requires the dedicated token even when other server secrets are configured',async()=>{
  delete process.env.CANVAS_SOURCE_ATTESTER_JWT;
  process.env.CANVAS_MEDIA_WORKER_JWT=jwt('canvas_media_worker');process.env.SUPABASE_SERVICE_ROLE_KEY=jwt('service_role');
  expect(await send()).toBe(false);expect(fetch).not.toHaveBeenCalled();
});
it('requires explicit binding enablement; permission to attest uploads alone is not enough',async()=>{
  delete process.env.CANVAS_BINDING_ATTESTATION_ENABLED;process.env.CANVAS_SOURCE_ATTESTATION_ENABLED='true';
  expect(await send()).toBe(false);expect(fetch).not.toHaveBeenCalled();
});
it('rejects a service credential as the configured public key',async()=>{
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=jwt('service_role');
  expect(await send()).toBe(false);expect(fetch).not.toHaveBeenCalled();
});
it.each([origin.replace('https:','http:'), origin+'/rest/v1/rpc/canvas_attest_source', origin+'/?rpc=other', origin+'/#fragment'])('rejects a non-origin project URL',async(url)=>{
  process.env.NEXT_PUBLIC_SUPABASE_URL=url;
  expect(await send(url)).toBe(false);expect(fetch).not.toHaveBeenCalled();
});
it('rejects userinfo and mismatching user or routing storage project before HTTP',async()=>{
  const url=new URL(origin);url.username=randomBytes(8).toString('hex');url.password=randomBytes(8).toString('hex');
  process.env.NEXT_PUBLIC_SUPABASE_URL=url.href;expect(await send(url.href)).toBe(false);
  process.env.NEXT_PUBLIC_SUPABASE_URL=origin;expect(await send('https://other.example.invalid')).toBe(false);
  process.env.SUPABASE_URL='https://other.example.invalid';expect(await send()).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});
it('returns only an exact success on the fixed HTTPS RPC, with the dedicated role and public project key',async()=>{
  expect(await send()).toBe(true);expect(fetch).toHaveBeenCalledTimes(1);
  const [url,opts]=(fetch as jest.MockedFunction<typeof fetch>).mock.calls[0];
  expect(url).toBe(origin+'/rest/v1/rpc/canvas_attest_bindings');
  expect(opts).toMatchObject({method:'POST',redirect:'error',credentials:'omit',cache:'no-store'});
  expect(JSON.parse(String(opts?.body))).toEqual(args);
  expect(new Headers(opts?.headers).get('authorization')===`Bearer ${process.env.CANVAS_SOURCE_ATTESTER_JWT}`).toBe(true);
  expect(new Headers(opts?.headers).get('apikey')===process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY).toBe(true);
});

it('requires an unexpired dedicated issuer and sends only a scoped digest to the permit endpoint',async()=>{
  const {authorizeCardSpeech}=await import('../speech-permit');
  const grant=randomUUID(),input={p_site_id:args.p_site_id,p_request_id:randomUUID(),p_grant:grant,p_owner:randomBytes(32).toString('hex')};
  const issue=()=>authorizeCardSpeech(args.p_actor,input,new AbortController().signal);
  for(const token of [jwt('service_role'),jwt('authenticated'),jwt('canvas_source_attester'),jwt('canvas_speech_issuer',0)]){
    process.env.CANVAS_SPEECH_ISSUER_JWT=token;
    await expect(issue()).rejects.toMatchObject({code:'transcription_unavailable'});
  }
  expect(fetch).not.toHaveBeenCalled();
  process.env.CANVAS_SPEECH_ISSUER_JWT=jwt('canvas_speech_issuer');
  await issue();
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url,options]=jest.mocked(fetch).mock.calls[0];
  expect(url).toBe(`${origin}/rest/v1/rpc/authorize_canvas_card_speech`);
  expect(options?.body).not.toContain(grant);expect(options?.body).not.toContain(input.p_owner);
  expect(JSON.parse(String(options?.body))).toEqual({p_actor:args.p_actor,p_site_id:args.p_site_id,p_request_id:input.p_request_id,p_digest:expect.stringMatching(/^[a-f0-9]{64}$/)});
});
