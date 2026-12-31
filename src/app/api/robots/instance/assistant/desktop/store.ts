import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getTrackingRedisClient } from '@/lib/utils/tracking-redis-client';
import { assertAssistantRecoveryActive } from '@/lib/services/robot-instance/assistant-recovery';
import { assertToolScreenAccess } from '@/app/api/agents/tools/router/screen-access';
import { supabaseAdmin } from '@/lib/database/supabase-client';
import { resolveAssistantWorkspaceSource } from '../workspace-source';
import { signProposal, type Address, type DesktopResult, type DesktopScope, type DesktopSession } from './protocol';
import type { Proposal } from './tools';

type Pending = { scope:DesktopScope; address:Address; token:string; signed:string; tool:string; deadline:number };
const key = (action:string, revision:number) => `desktop:v1:${action}:${revision}`;
const lifetime = 1800;

export async function standalone(scope:DesktopScope) {
  const {data,error} = await supabaseAdmin.from('remote_instances').select('user_id')
    .eq('id',scope.instanceId).eq('site_id',scope.siteId).maybeSingle();
  if (error || data?.user_id !== scope.userId || (await resolveAssistantWorkspaceSource(scope)).kind !== 'instance') {
    throw Error('Standalone instance required');
  }
}

async function active(row:Pending) {
  const {userId,siteId,instanceId} = row.scope;
  await standalone(row.scope);
  await assertToolScreenAccess(row.tool,{userId,siteId});
  await assertAssistantRecoveryActive({userId,siteId,instanceId,userMessageLogId:row.address.action,turnId:row.address.turn});
  if (row.deadline <= Date.now()) throw Error('Desktop proposal expired');
}

async function pending(action:string,revision:number): Promise<Pending | null> {
  const data = await getTrackingRedisClient().get(key(action,revision));
  return data ? JSON.parse(data) : null;
}

export async function publish(session:DesktopSession, action:string, turn:string, runId:string, proposal:Proposal, token:string) {
  const {scope,challenge,revision} = session;
  const address = {runId,action,turn,revision,challenge,operation:randomUUID(),call:proposal.call};
  const now = Date.now();
  const deadline = Math.min(now + 180000, scope.expires);
  const signed = signProposal({iss:'makinari',aud:'makinari-desktop',v:1,type:'local_tool_request',
    iat:Math.floor(now/1000),exp:Math.floor(deadline/1000),scope,address,name:proposal.name,args:proposal.args});
  const row = {scope,address,token,signed,deadline,tool:proposal.name};
  await active(row);
  const saved = await getTrackingRedisClient().set(key(action,revision),JSON.stringify(row),'EX',lifetime,'NX');
  if (!saved) throw Error('Duplicate Desktop proposal');
  return {deadline,operation:address.operation};
}

export async function observe(session:DesktopSession,action:string,runId:string) {
  const row = await pending(action,session.revision);
  if (!row || row.address.runId !== runId || row.address.challenge !== session.challenge ||
      !isDeepStrictEqual(session.scope,row.scope)) return;
  await active(row);
  if (!await getTrackingRedisClient().exists(`${key(action,session.revision)}:result`)) return row.signed;
}

export async function accept(result:DesktopResult) {
  const {address,scope} = result;
  const row = await pending(address.action,address.revision);
  if (!row || !isDeepStrictEqual(scope,row.scope) || !isDeepStrictEqual(address,row.address) || result.next === address.challenge) {
    throw Error('Wrong continuation');
  }
  const id = `${key(address.action,address.revision)}:result`;
  const redis = getTrackingRedisClient();
  if (!await redis.exists(id)) {
    await active(row);
    await redis.set(id,JSON.stringify(result),'EX',lifetime,'NX');
  }
  const stored = await redis.get(id);
  if (!stored || !isDeepStrictEqual(result,JSON.parse(stored))) throw Error('Conflicting receipt');
  return row.token;
}

export async function readReceipt(action:string, revision:number, operation:string) {
  const data = await getTrackingRedisClient().get(`${key(action,revision)}:result`);
  if (!data) return null;
  const result:DesktopResult = JSON.parse(data);
  if (result.address.operation !== operation) throw Error('Unexpected receipt');
  return {receipt:result.receipt,next:result.next};
}