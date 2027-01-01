import type {SupabaseClient} from '@supabase/supabase-js';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {FIRST_PARTY_HOST,FIRST_PARTY_PROJECT_REF} from '../../database/first-party-realm';
import {maxCanvasImageBytes,identifyCanvasUpload} from '../source-formats';
import {fail,uuid} from './contract';

// Snapshot of the web client's public module art. Not a path supplied by tools.
export const moduleNames=['ai-activities','ai-goals','assets','billing','calendar','campaigns','channels','check-in','code','connectors','conversations','cost-reports','database','inventory','leads','order-lines','orders','performance','point-of-sale','price-lists','sales','segments','tasks','workflows'];
export type BrandRow={id:string;name:string;file_type:string;file_size:number|null;is_public:boolean;file_path:string;canvas_import_source_id:string|null};
export const referenceName=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.webp$/;
export type ImportCandidate={name:string;mime:string;asset?:BrandRow;module?:string;reference?:string};
export const digest=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex');

// Only accept a literal same-project Assets key within the admitted site.
// Never fetch the URL in an asset record. Use the delegated Storage SDK.
export function assetKey(origin:string,site:string,row:BrandRow){
  if(!uuid.safeParse(site).success || !row.file_size || row.file_size>maxCanvasImageBytes || row.file_size<1)return;
  const configured=origin.replace(/\/$/,'');
  const allowed=[`https://${FIRST_PARTY_HOST}`,`https://${FIRST_PARTY_PROJECT_REF}.supabase.co`];
  const origins=allowed.includes(configured)?allowed:[configured];
  for(const host of origins){
    const prefix=`${host}/storage/v1/object/public/assets/`;
    if(!row.file_path?.startsWith(prefix))continue;
    const key=row.file_path.slice(prefix.length);
    if(key.length>1024 || !key.startsWith(site+'/') || !key.split('/').every(part=>/^[a-z0-9_-][a-z0-9._-]*$/i.test(part)))return;
    if(!/\.(?:png|jpe?g|webp)$/i.test(key) || !['image/png','image/jpeg','image/webp'].includes(row.file_type))return;
    return key;
  }
}

export type BrandStorage=ReturnType<typeof createBrandStorage>;
export function createBrandStorage(db:SupabaseClient,origin:string,actor:string,signal:AbortSignal){
  async function rows(site:string,ids:string[]):Promise<BrandRow[]>{
    if(!ids.length)return [];
    const {data,error}=await db.from('assets').select('id,name,file_type,file_size,is_public,file_path,canvas_import_source_id')
      .eq('site_id',site).in('id',ids);
    if(error || !data || data.length!==ids.length || new Set(data.map(r=>r.id)).size!==ids.length || data.some(r=>!ids.includes(r.id)))fail('forbidden');
    return data;
  }
  async function download(bucket:string,path:string,size?:number){
    signal.throwIfAborted();
    const options={signal,cache:'no-store',redirect:'error'} satisfies RequestInit;
    const result=await db.storage.from(bucket).download(path,{},options).asStream();
    if(result.error || !result.data)fail('asset_unavailable');
    const reader=result.data.getReader(),bytes=Buffer.alloc(size??maxCanvasImageBytes);
    let offset=0;
    try{
      for(;;){
        const {done,value}=await reader.read();if(done)break;
        if(offset+value.byteLength>bytes.length){await reader.cancel();fail('asset_unavailable');}
        bytes.set(value,offset);offset+=value.byteLength;
      }
    }finally{reader.releaseLock();}
    if(!offset || (size!==undefined && offset!==size))fail('asset_unavailable');
    return bytes.subarray(0,offset);
  }
  return {rows,eligible:(site:string,row:BrandRow)=>!!assetKey(origin,site,row),
    async prepare(site:string,candidate:ImportCandidate,check:()=>Promise<void>,beforeEffect:()=>void,newCopy=false){
      const {asset,module,reference,mime,name}=candidate;
      let bytes:Buffer;
      if(asset){
        const key=assetKey(origin,site,asset);if(!key)fail('asset_unavailable');
        bytes=await download('assets',key,asset.file_size!);
      }else if(reference && referenceName.test(reference) && uuid.safeParse(site).success){
        bytes=await download('assets',`brand-references/${site}/${reference}`);
      }else if(module && moduleNames.includes(module)){
        bytes=await readFile(join(process.cwd(),'src/lib/canvas/module-art',module+'.webp'));
      }else fail('asset_unavailable');
      const {staticRasterSize}=await import('../media/static-raster');
      const size=await staticRasterSize(bytes,mime,signal);if(!size)fail('asset_unavailable');
      const hash=digest(bytes),{ext}=identifyCanvasUpload(bytes,mime);
      // Reuse the stable copy by default. An explicit new copy is a separate
      // immutable object, never an overwrite or a replay of a previous upload.
      const seed=digest(JSON.stringify(['canvas-brand-v1',site,actor,asset?.id??module??reference,hash,name]));
      const id=newCopy?randomUUID():`${seed.slice(0,8)}-${seed.slice(8,12)}-4${seed.slice(13,16)}-a${seed.slice(17,20)}-${seed.slice(20,32)}`;
      const path=`${site}/${id}/${hash}.${ext}`;
      await check();signal.throwIfAborted();
      const current=async()=>{
        const {data,error}=await db.rpc('canvas_workspace_images',{p_site_id:site,p_asset_ids:[id]});
        if(error || !Array.isArray(data) || data.length>1)fail('asset_unavailable');
        const row=data[0];
        if(row && (row.id!==id || row.digest!==hash || row.bytes!==bytes.length || row.mime!==mime || !row.object_version || !row.object_id))fail('asset_unavailable');
        return row;
      };
      let row=await current();
      const reused=!!row;
      if(!row){
        beforeEffect();
        const {data,error}=await db.rpc('canvas_admit_source',{p_site_id:site,p_asset_id:id,p_name:name,p_digest:hash,p_ext:ext,p_mime:mime,p_size:bytes.length});
        if(error || data?.id!==id || data.name!==name || data.mime!==mime)fail('asset_unavailable');
        await check();signal.throwIfAborted();
        await db.storage.from('canvas-sources').upload(path,bytes,{contentType:mime,cacheControl:'0',upsert:false});
        row=await current();
      }
      if(!row || digest(await download('canvas-sources',path,bytes.length))!==hash)fail('asset_unavailable');
      await check();signal.throwIfAborted();
      const after=await current();
      if(!after || after.object_id!==row.object_id || after.object_version!==row.object_version)fail('asset_unavailable');
      return {row,size,reused};
    }};
}