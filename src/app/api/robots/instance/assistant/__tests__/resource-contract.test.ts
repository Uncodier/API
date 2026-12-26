import { randomUUID } from 'node:crypto';
import { parseResourceContext } from '@/lib/tools/resource-context';
import { bindResource, type ResourceRegistration } from '@/lib/tools/resource-binding';
import { hasAssistantOwner } from '@/lib/services/robot-instance/assistant-ownership';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root=resolve(__dirname,'..');
it('keeps the ordinary decision loop independent of resource families',()=>{
  expect(existsSync(resolve(root,'canvas/route.ts'))).toBe(false);
  for(const file of ['route','request-bound-ask','request-ordinary','request-assistant','request-catalog']) {
    const source=readFileSync(resolve(root,`${file}.ts`),'utf8');
    expect(source).not.toMatch(/canvas|documentInstructions|documentDiscovery|apply_captions|transcribe_video/i);
  }
});
it('keeps the interactive audio adapter free of provider calls, pricing and issuer credentials',()=>{
  const source=readFileSync(resolve(process.cwd(),'src/lib/canvas/assistant/live-speech.ts'),'utf8');
  expect(source).toContain('prepareAssistantTranscription');
  expect(source).not.toMatch(/transcribeAudioBuffer|deductCredits|PRICING|Azure|payer|ISSUER_JWT|p_grant|p_model/);
});

it('removing the registration rejects its selector and unrelated turns never open its implementation',async()=>{
  const siteId=randomUUID(),scope={siteId,actorId:randomUUID(),actionId:randomUUID(),instanceId:randomUUID(),
    signal:new AbortController().signal,ownerProof:randomUUID(),message:'Review the inventory',
    live:{routing:{siteId,payer:'platform' as const},assertActive:async()=>{}}};
  const request=new Request('https://api.example.invalid');
  const selector={type:'canvas',id:randomUUID(),version:1,read_only:true,selection:[]};
  expect(()=>parseResourceContext(selector,[])).toThrow();
  const empty=bindResource(request,scope,undefined,[]);
  expect(await empty.inspect()).toEqual([]);
  expect(await empty.receipt()).toBeUndefined();
  const inspect=jest.fn(async()=>[]);
  const receipt={eventId:randomUUID(),accepted:true};
  const other:ResourceRegistration={binding:'fixture-event',parse:raw=>(raw as {key:string}).key,operation:()=> 'write',
    open:jest.fn(async()=>({inspect,receipt:async()=>receipt}))};
  const context=parseResourceContext({type:other.binding,key:'demo'},[other]);
  const binding=bindResource(request,scope,context,[other]);
  expect(other.open).not.toHaveBeenCalled();
  await Promise.all([binding.inspect(),binding.inspect()]);
  expect(other.open).toHaveBeenCalledTimes(1);
  expect(other.open).toHaveBeenCalledWith(request,scope,'demo');
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(await binding.receipt()).toEqual(receipt);
});
it('does not accept conflicting or missing ownership evidence',()=>{
  expect(hasAssistantOwner({})).toBe(false);
  expect(hasAssistantOwner({assistant_owner_hash:'b'.repeat(64)})).toBe(true);
  expect(hasAssistantOwner({native_canvas_owner_hash:'a'.repeat(64)})).toBe(true);
  expect(hasAssistantOwner({assistant_owner_hash:'a'.repeat(64),native_canvas_owner_hash:'b'.repeat(64)})).toBe(false);
});
