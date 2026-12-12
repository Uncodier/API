import { createHash,createHmac,timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { fail,nodeClock,savedReceipt,uuid,version,type Submission } from './contract';
import type { ScreenStore } from './store';

export const lookup=z.object({site_id:uuid,request_id:uuid,instance_id:uuid.optional(),instance_node_id:uuid.optional()}).strict()
  .refine(v=>!v.instance_node_id || !!v.instance_id);
export type Lookup=z.infer<typeof lookup>;
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const row=z.object({status:z.enum(['completed','running','failed','failed_after_write','unknown']),fingerprint:digest,owner_hash:digest,
  screen:z.enum(['assets','canvases','contentCreator','collection']),resource_id:uuid,version:version.nullable(),
  request_id:uuid,instance_id:uuid,node_id:uuid.nullable(),receipt:z.unknown().nullable(),read_only:z.boolean(),node_run_updated_at:nodeClock.nullable()});
function proof(actor:string,site:string,request:string,fingerprint:string) {
  // This host-only MAC distinguishes a genuine API execution from a caller
  // manually invoking user-accessible SQL with their own chosen owner hash.
  // It has no DB privileges and is never a replacement for the user session.
  const root=process.env.ENCRYPTION_KEY;
  if(!root || Buffer.byteLength(root)<32) fail('unavailable');
  return createHmac('sha256',root).update('screen-assistant/owner/v1\0').update(JSON.stringify([actor,site,request,fingerprint])).digest('hex');
}
export const ownerHash=(owner:string)=>createHash('sha256').update(owner).digest('hex');
export function executionOwner(store:ScreenStore,s:Submission) {return proof(store.actor,s.site_id,s.request_id,s.fingerprint);}
export async function observeTurn(store:ScreenStore,ref:Lookup,replay:boolean,fingerprint?:string) {
  await store.verify();
  const raw=await store.rpc('observe_screen_turn',{p_site_id:ref.site_id,p_request_id:ref.request_id,p_instance_id:ref.instance_id??null,p_node_id:ref.instance_node_id??null});
  return projectObservation(store,ref,raw,replay,fingerprint);
}
export function projectObservation(store:ScreenStore,ref:Lookup,raw:unknown,replay:boolean,fingerprint?:string) {
  const r=row.safeParse(raw);
  if(!r.success) fail('unavailable');const t=r.data;
  if(t.request_id!==ref.request_id || (ref.instance_id && t.instance_id!==ref.instance_id) || t.node_id!==(ref.instance_node_id??null)) fail('not_found');
  if(!timingSafeEqual(Buffer.from(t.owner_hash,'hex'),Buffer.from(ownerHash(proof(store.actor,ref.site_id,t.request_id,t.fingerprint)),'hex'))) fail('not_found');
  if(fingerprint!==undefined && fingerprint!==t.fingerprint) fail('operation_mismatch');
  const collection=t.screen==='collection',asset=t.screen==='assets';
  if((t.screen==='contentCreator')!==!!t.node_id || (asset || collection)!==(t.version===null) || (collection && t.resource_id!==ref.site_id)) fail('unavailable');
  const resource=collection?{kind:'collection',id:ref.site_id}:asset?{kind:'asset',id:t.resource_id}:{kind:'canvas',id:t.resource_id,version:t.version};
  if(t.node_run_updated_at && (t.read_only || t.screen!=='contentCreator')) fail('unavailable');
  if(t.receipt && (t.read_only || asset)) fail('unavailable');
  const receipt=t.receipt?savedReceipt(t.receipt,collection?uuid.parse((t.receipt as {canvas_id?:unknown}).canvas_id):t.resource_id):undefined;
  if((t.status==='failed_after_write' && !receipt) || (t.status==='failed' && receipt)) fail('unavailable');
  return {status:t.status,...(replay && {replayed:true}),success:t.status==='completed',
    ...(t.node_run_updated_at && {node_run_updated_at:t.node_run_updated_at}),
    request_id:t.request_id,instance_id:t.instance_id,...(t.node_id && {instance_node_id:t.node_id}),screen_key:collection?'canvases':t.screen,resource,...(receipt && {receipt})};
}
export async function finishTurn(store:ScreenStore,s:Submission,status:'completed'|'failed'|'unknown') {
  const ok=await store.rpc('finish_screen_turn',{p_site_id:s.site_id,p_request_id:s.request_id,p_owner:executionOwner(store,s),p_status:status});
  if(ok!==true) fail('unknown_outcome');
}
