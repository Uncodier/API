import { z } from 'zod';
import { fail,uuid,version } from './contract';
import { projectObservation } from './outcome';
import type { ScreenStore } from './store';

const address = z.object({site_id:uuid,instance_id:uuid,instance_node_id:uuid.optional(),
  screen_key:z.enum(['canvases','contentCreator','assets']),resource:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('canvas'),id:uuid,version}).strict(),z.object({kind:z.literal('asset'),id:uuid}).strict(),
    z.object({kind:z.literal('collection'),id:uuid}).strict()])}).strict();

/** Only bounded, attested, already-visible status metadata; not an instance log
 * or model history. Do not offer the caller an unfiltered actor/site index. */
export async function recentScreenTurns(store:ScreenStore,raw:unknown) {
  const parsed=address.safeParse(raw);if(!parsed.success) fail('invalid_input');
  const a=parsed.data,r=a.resource;
  if((a.screen_key==='assets')!==(r.kind==='asset') || (a.screen_key==='contentCreator')!==!!a.instance_node_id ||
    (r.kind==='collection' && (a.screen_key!=='canvases' || r.id!==a.site_id))) fail('invalid_input');
  await store.verify();
  const rows=await store.rpc('screen_turn_history',{p_site_id:a.site_id,p_instance_id:a.instance_id,p_node_id:a.instance_node_id??null,
    p_screen:r.kind==='collection'?'collection':a.screen_key,p_resource_id:r.id,p_version:r.kind==='canvas'?r.version:null});
  if(!Array.isArray(rows) || rows.length>20) fail('unavailable');
  const items=rows.map(row=>{
    const id=uuid.safeParse(row?.request_id);if(!id.success) fail('unavailable');
    const item=projectObservation(store,{...a,request_id:id.data},row,true);
    if(item.screen_key!==a.screen_key || item.resource.kind!==r.kind || item.resource.id!==r.id ||
      (r.kind==='canvas' && item.resource.version!==r.version)) fail('unavailable');
    return item;
  });
  return {items};
}
