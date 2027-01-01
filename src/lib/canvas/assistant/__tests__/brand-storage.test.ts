import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {SupabaseClient} from '@supabase/supabase-js';
import {assetKey,createBrandStorage,digest,moduleNames} from '../brand-storage';
import {CanvasBrandKit,prepareInput} from '../brand-kit';
import {toolParameters} from '../caption-edit';
import {fail} from '../contract';
import {staticRasterSize} from '../../media/static-raster';
import {compileComponent} from '../components';
import type {ScreenStore} from '../store';
import {withToolInvocation} from '@/lib/services/tool-invocation';

const origin='https://example.invalid',site=randomUUID(),actor=randomUUID(),id=randomUUID();
const path=`${origin}/storage/v1/object/public/assets/${site}/logo.webp`;
const prepare={resource:`asset:${id}`,operation:'copy_to_private_canvas_library'};
async function fixture(){
  const bytes=await readFile('src/lib/canvas/module-art/leads.webp');
  const row={id,name:'logo.webp',file_type:'image/webp',is_public:false,file_path:path,file_size:bytes.length,canvas_import_source_id:null};
  const source={id:'',digest:digest(bytes),bytes:bytes.length,mime:row.file_type,object_id:randomUUID(),object_version:'one'};
  const state={rows:[row],stored:false,wrongBytes:false,modules:true,logo:randomUUID()+'.webp',reference:false,oversize:false};
  const stored=new Map<string,typeof source>();
  const upload=jest.fn(async(key:string,value:Buffer,options:any)=>{
    expect(key).toBe(`${site}/${source.id}/${source.digest}.webp`);
    expect(value.equals(bytes)).toBe(true);expect(options.upsert).toBe(false);
    stored.set(source.id,{...source});state.stored=true;return {error:null};
  });
  const calls:string[]=[];
  const db={from:(table:string)=>({select:()=>({eq:(field:string,value:string)=>({in:async(_:string,ids:string[])=>{
    expect([table,field,value]).toEqual(['assets','site_id',site]);calls.push('rows');
    return {data:state.rows.filter(a=>ids.includes(a.id)),error:null};
  }})})}),storage:{from:(bucket:string)=>({upload,download:(key:string)=>({asStream:async()=>{
    expect(key).toBe(bucket==='assets'?(state.reference?`brand-references/${site}/${state.logo}`:`${site}/logo.webp`):`${site}/${source.id}/${source.digest}.webp`);
    return {data:new ReadableStream({start(c){c.enqueue(state.wrongBytes && bucket==='canvas-sources'?Buffer.alloc(bytes.length):bytes);if(state.oversize)c.enqueue(Buffer.alloc(8388608));c.close();}})};
  }})})},rpc:async(name:string,a:any)=>{
    calls.push(name);expect(a.p_site_id).toBe(site);
    if(name==='canvas_admit_source'){
      source.id=a.p_asset_id;
      return {data:{id:source.id,mime:a.p_mime,name:a.p_name}};
    }
    if(name==='canvas_workspace_images')return {data:state.stored?a.p_asset_ids.flatMap((key:string)=>stored.get(key)??[]):[]};
    throw Error('unexpected');
  }};
  const storage=createBrandStorage(db as unknown as SupabaseClient,origin,actor,new AbortController().signal);
  const store={brandStorage:storage,designTokens:async()=>{
    calls.push('identity');return {modules:state.modules,official:path,primary_font:'Inter',accent_color:'#efe',visual:{logo:state.logo,icon:path}};
  },rpc:async(name:string,a:any)=>{
    if(name==='canvas_asset_catalog'){
      calls.push('catalog');return {items:state.rows.map(r=>({...r,public_media:false,insertable:false})),next:null,can_upload:true};
    }
    return (await db.rpc(name,a)).data;
  }} as unknown as ScreenStore;
  const kit=new CanvasBrandKit(store,site);
  return {kit,store,source,state,calls,upload,row,check:()=>kit.recheck(true)};
}
it('validates all 24 bundled module images with the same full decoder as the editor',async()=>{
  expect(new Set(moduleNames).size).toBe(24);
  for(const name of moduleNames){
    const data=await readFile(`src/lib/canvas/module-art/${name}.webp`);
    expect(await staticRasterSize(data,'image/webp',new AbortController().signal)).toBeTruthy();
  }
});
it('describes batch selection and rejects malformed or unoffered resources before any copy',async()=>{
  expect(toolParameters(prepareInput).properties.operation.enum).toContain('prepare_batch');
  const {kit,upload,check}=await fixture();await kit.read({});
  for(const fields of [{},{resources:[]},{resource:'brand:logo'},{groups:['all']},{groups:['brand_identity'],site_id:site},
    {resources:['brand:logo','https://example.invalid/image.png']},{resources:Array(33).fill('brand:logo')}]){
    await expect(kit.prepare({operation:'prepare_batch',...fields},check)).rejects.toMatchObject({code:'invalid_input'});
  }
  await expect(kit.prepare({operation:'prepare_batch',resources:['brand:logo','brand:icon']},check)).rejects.toMatchObject({code:'forbidden'});
  expect(upload).not.toHaveBeenCalled();
});
it('expands identity and all 24 modules once, deduplicates overlap and reuses confirmed results',async()=>{
  const {store}=await fixture();
  const sources=new Map<string,Record<string,unknown>>();
  const visual={logo:randomUUID()+'.webp',icon:randomUUID()+'.webp'};
  store.designTokens=async()=>({modules:true,visual});
  const rpc=store.rpc;
  store.rpc=async(name,args)=>name==='canvas_workspace_images'?(args.p_asset_ids as string[]).flatMap(key=>sources.get(key)??[]):rpc(name,args);
  const copy=jest.fn(async()=>{
    const id=randomUUID();
    const row={id,mime:'image/webp',bytes:100,digest:digest(id),object_id:randomUUID(),object_version:'one'};
    sources.set(id,row);
    return {row,size:{width:512,height:512},reused:false};
  });
  store.brandStorage!.prepare=copy;
  const kit=new CanvasBrandKit(store,site);await kit.read({});
  const batch={operation:'prepare_batch',groups:['brand_identity','product_modules'],resources:['brand:logo','module:campaigns']};
  const check=()=>kit.recheck(true);
  const result=await kit.prepare(batch,check);
  expect(result).toMatchObject({status:'ready',created:26,reused:0,saved:false});
  if(!('items' in result))throw Error('Missing items');
  expect(result.items).toHaveLength(26);expect(new Set(result.items.map(r=>r.resource)).size).toBe(26);
  expect(await kit.prepare(batch,check)).toMatchObject({status:'ready',created:0,reused:26});
  expect(copy).toHaveBeenCalledTimes(26);
  sources.clear();await expect(kit.prepare(batch,check)).rejects.toMatchObject({code:'stale_selection'});
});
it('returns the partial batch to the agent without dispatching remaining or replaying uncertain copies',async()=>{
  const {kit,store,check}=await fixture();await kit.read({});
  const copy=jest.fn().mockImplementationOnce(()=>fail('asset_unavailable'))
    .mockImplementationOnce((_site,_candidate,_check,effect)=>{effect();throw Error('ambiguous');});
  store.brandStorage!.prepare=copy;
  await expect(kit.prepare({operation:'prepare_batch',resources:['brand:logo']},check)).resolves.toMatchObject({status:'partial',unavailable:['brand:logo']});
  const batch={operation:'prepare_batch',resources:['module:campaigns','module:leads']};
  const partial={saved:false,status:'partial',items:[],created:0,unconfirmed:['module:campaigns'],remaining:['module:leads']};
  await expect(kit.prepare(batch,check)).resolves.toMatchObject(partial);
  await expect(kit.prepare(batch,check)).resolves.toMatchObject(partial);
  expect(copy).toHaveBeenCalledTimes(2);
});
it('offers only scoped sources, copies once, verifies bytes and reconciles the same content in a later request',async()=>{
  const {kit,store,check,source,upload}=await fixture();
  await expect(kit.prepare(prepare,check)).rejects.toMatchObject({code:'forbidden'});
  const found=await kit.read({});
  expect(found.resources[0]).toMatchObject({role:'site_logo',status:'private_copy_available',resource:prepare.resource});
  expect(JSON.stringify(found)).not.toContain(origin);
  expect(found.modules).toContain('module:leads');
  const ui=compileComponent({recipe:'message',label:'Hello'},kit.tokens);
  expect(ui.html).toContain('Inter,sans-serif');expect(ui.html).toContain('#eeffee');
  const ready=await kit.prepare(prepare,check);
  if(!('layer' in ready))throw Error('Single result expected');
  expect(ready.saved).toBe(false);expect(ready.layer).toContain(`data-workspace-image="${source.id}:${source.digest}"`);
  await expect(kit.prepare(prepare,check)).resolves.toMatchObject({marker:ready.marker,reused:true});
  const other=new CanvasBrandKit(store,site);await other.read({});
  await expect(other.prepare(prepare,()=>other.recheck(true))).resolves.toMatchObject({marker:ready.marker,reused:true});
  expect(upload).toHaveBeenCalledTimes(1);
});
it('resolves the official upload by role, never exposing the underlying filename',async()=>{
  const {kit,state,check}=await fixture();state.reference=true;
  const result=await kit.read({});
  expect(result.visual_references).toEqual([{role:'logo',resource:'brand:logo',status:'private_copy_available'}]);
  expect(JSON.stringify(result)).not.toContain(state.logo);
  await expect(kit.prepare({...prepare,resource:'brand:logo'},check)).resolves.toMatchObject({private_copy:true});
  state.logo=randomUUID()+'.webp';await expect(check()).rejects.toMatchObject({code:'stale_selection'});
});
it('can deliberately copy a ready layer when its original is also eligible',async()=>{
  const {kit,store,check,source,upload}=await fixture();
  const rpc=store.rpc;
  store.rpc=async(name,args)=>{
    if(name!=='canvas_workspace_images')return rpc(name,args);
    const rows=await rpc(name,args);
    return (args.p_asset_ids as string[]).includes(id)?[...rows,{...source,id}]:rows;
  };
  const found=await kit.read({});
  expect(found.resources[0].status).toBe('playback_reference');
  expect(await kit.prepare(prepare,check)).toMatchObject({reused:true});
  const call=randomUUID();
  const fresh=()=>withToolInvocation(call,()=>kit.prepare({...prepare,new_copy:true},check));
  expect(await fresh()).toMatchObject({reused:false});
  await expect(fresh()).rejects.toMatchObject({code:'tool_call_already_executed'});
  expect(upload).toHaveBeenCalledTimes(1);
  expect(source.id).not.toBe(id);
});
it('bounds reference streams even without catalog length, before any upload',async()=>{
  const {kit,state,check,upload}=await fixture();state.reference=true;state.oversize=true;await kit.read({});
  await expect(kit.prepare({...prepare,resource:'brand:logo'},check)).rejects.toMatchObject({code:'asset_unavailable'});
  expect(upload).not.toHaveBeenCalled();
});
it('rejects changed bytes after upload without a retry',async()=>{
  const {kit,state,check,upload}=await fixture();await kit.read({});state.wrongBytes=true;
  await expect(kit.prepare(prepare,check)).rejects.toMatchObject({code:'asset_prepare_unconfirmed'});
  await expect(kit.prepare(prepare,check)).rejects.toMatchObject({code:'asset_prepare_unconfirmed'});
  expect(upload).toHaveBeenCalledTimes(1);
});
it.each([true,false])('creates a different immutable object only on explicit new_copy (uncertain=%s)',async uncertain=>{
  const {kit,state,check,upload,source}=await fixture();await kit.read({});
  state.wrongBytes=uncertain;
  if(uncertain)await expect(kit.prepare(prepare,check)).rejects.toMatchObject({code:'asset_prepare_unconfirmed'});
  else await kit.prepare(prepare,check);
  const first=source.id;
  state.wrongBytes=false;
  const second=await kit.prepare({...prepare,new_copy:true},check);
  expect(second).toMatchObject({reused:false,saved:false,marker:expect.stringContaining(source.id)});
  expect(source.id).not.toBe(first);
  expect(upload).toHaveBeenCalledTimes(2);
  expect(upload.mock.calls[0][0]).toContain(first);
  expect(upload.mock.calls[1][0]).toContain(source.id);
});
it('accepts a new independent result, revalidates by ID once and still detects revocation',async()=>{
  const {kit,state,row,calls,check}=await fixture();
  for(const query of ['logo','icon','variant','hero','campaigns'])await kit.read({query});
  state.rows.unshift({...row,id:randomUUID(),name:'logo-other.webp'});calls.length=0;
  await check();expect(calls.sort()).toEqual(['identity','rows']);
  state.rows.pop();await expect(check()).rejects.toMatchObject({code:'forbidden'});
});
it('does not offer module art to other brands or accept unscoped source keys',async()=>{
  const {kit,state,row,check}=await fixture();state.modules=false;
  expect((await kit.read({})).modules).toEqual([]);
  await expect(kit.prepare({...prepare,resource:'module:leads'},check)).rejects.toMatchObject({code:'forbidden'});
  expect(assetKey(origin,randomUUID(),row)).toBeUndefined();
  expect(assetKey('https://other.invalid',site,row)).toBeUndefined();
  expect(assetKey(origin,site,{...row,file_path:path+'?variant=1'})).toBeUndefined();
});