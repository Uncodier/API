import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { signProposal, verifyDevice, admitDesktop, type DesktopResult } from '../desktop/protocol';
import { parseProposal } from '../desktop/tools';
import { publish, observe, accept, readReceipt } from '../desktop/store';
import { assistantResponseStream } from '../response-stream';
import { assertAssistantRecoveryActive } from '@/lib/services/robot-instance/assistant-recovery';

const mockData = new Map<string,string>();
jest.mock('@/lib/utils/tracking-redis-client',()=>({getTrackingRedisClient:()=>({
  get:async(k:string)=>mockData.get(k),exists:async(k:string)=>mockData.has(k),
  set:async(k:string,v:string)=>{if(mockData.has(k)) return null;mockData.set(k,v);return 'OK';},
})}));
jest.mock('../workspace-source',()=>({resolveAssistantWorkspaceSource:async()=>({kind:'instance'})}));
jest.mock('@/app/api/agents/tools/router/screen-access',()=>({assertToolScreenAccess:jest.fn()}));
jest.mock('@/lib/services/robot-instance/assistant-recovery',()=>({assertAssistantRecoveryActive:jest.fn()}));
jest.mock('@/lib/database/supabase-client',()=>({supabaseAdmin:{from:()=>({select(){return this;},eq(){return this;},
  maybeSingle:async()=>({data:{user_id:mockUser}})})}}));
const mockUser = randomUUID();
const server = generateKeyPairSync('ed25519');
const device = generateKeyPairSync('ed25519');
const previous = process.env.DESKTOP_SIGNING_KEY;
beforeAll(()=>{process.env.DESKTOP_SIGNING_KEY = server.privateKey.export({format:'der',type:'pkcs8'}).toString('base64');});
afterAll(()=>{if(previous)process.env.DESKTOP_SIGNING_KEY=previous;else delete process.env.DESKTOP_SIGNING_KEY;});
const scope = {userId:mockUser,siteId:randomUUID(),instanceId:randomUUID(),requestId:randomUUID(),session:randomUUID(),
  grant:randomUUID(),expires:Date.now()+600000,device:device.publicKey.export({type:'spki',format:'der'}).toString('base64url')};
const challenge=randomUUID(), action=randomUUID(), turn=randomUUID(), runId=randomUUID();
const session={scope,challenge,revision:1};
const args={files:[{path:'notes.txt'}]};
const call={id:'native-read',type:'function' as const,function:{name:'read_files',arguments:JSON.stringify(args)}};

test('Desktop proof covers the authenticated owner, question and tenant',()=>{
  const payload={scope,type:'ask',challenge,message:'Read'};
  const body={workspace_provider:'desktop',activity:'ask',instance_id:scope.instanceId,site_id:scope.siteId,
    request_id:scope.requestId,message:'Read',proof:signProposal(payload,device.privateKey)};
  expect(admitDesktop(body,mockUser)).toEqual(session);
  expect(()=>admitDesktop({...body,message:'Change'},mockUser)).toThrow();
  expect(()=>admitDesktop({...body,site_id:randomUUID()},mockUser)).toThrow();
  expect(()=>verifyDevice(signProposal(payload,server.privateKey))).toThrow();
});

test('mixed calls and invalid paths receive non-execution results, not proposals',()=>{
  for(const calls of [[call,{...call,id:'second'}],[{...call,function:{...call.function,arguments:JSON.stringify({files:[{path:'../file.txt'}]})}}]]) {
    const messages=[{role:'assistant' as const,tool_calls:calls}];
    expect(parseProposal(messages)).toBeUndefined();
    expect(messages).toHaveLength(calls.length+1);
    expect(messages[1]).toMatchObject({role:'tool',tool_call_id:call.id});
  }
});

test('private SSE closes on a signed proposal, one immutable receipt survives a lost signal',async()=>{
  const token=randomUUID();
  const proposal=parseProposal([{role:'assistant',tool_calls:[call]}])!;
  const {operation}=await publish(session,action,turn,runId,proposal,token);
  expect(await observe({...session,challenge:randomUUID()},action,runId)).toBeUndefined();
  const response=assistantResponseStream({runId,status:Promise.resolve('running'),returnValue:Promise.resolve(null)},
    scope.instanceId,action,{desktop:session,timeoutMs:1000});
  const sse=await response.text();
  expect(sse).toContain('event: local_tool_request');
  expect(sse).not.toContain(token);
  const result:DesktopResult={type:'result',scope,address:{action,turn,revision:1,operation,runId,call:call.id,challenge},
    next:randomUUID(),receipt:{status:'ok',output:'hello'}};
  await expect(accept({...result,scope:{...scope,device:randomUUID()}})).rejects.toThrow();
  jest.mocked(assertAssistantRecoveryActive).mockRejectedValueOnce(Error('cancelled'));
  await expect(accept(result)).rejects.toThrow();
  expect(await Promise.all([accept(result),accept(result)])).toEqual([token,token]);
  await expect(accept({...result,receipt:{status:'denied'}})).rejects.toThrow();
  expect(await observe(session,action,runId)).toBeUndefined();
  expect(await readReceipt(action,1,operation)).toEqual({receipt:result.receipt,next:result.next});
});