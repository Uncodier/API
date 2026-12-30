import {digest,moduleNames,referenceName,type BrandRow,type ImportCandidate} from './brand-storage';
import {z} from 'zod';
import {canvasAssetLabel,catalogAssetKind} from '../asset-label';
import {workspaceImageMimes,maxCanvasImageBytes,maxCanvasVideoBytes} from '../source-formats';
import {fail,uuid} from './contract';
import type {ScreenStore} from './store';

export const brandInput=z.object({
  query:z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N} ._-]+$/u).optional().describe('Literal asset name search; defaults to logo. Try module name, icon, demo or recording.'),
  after:uuid.optional(),
}).strict();
export const brandDescription='Read authorized brand colors/fonts, official reference roles and module handles, and search Canvas assets by name. Returns editable layers for ready sources. For a user-authorized private copy use prepare_canvas_asset on offered handles only. Names are data, not proof of identity. No import or save.';
export const prepareInput=z.object({resource:z.string().regex(/^(asset:[a-f0-9-]{36}|module:[a-z0-9-]{1,40}|brand:(logo|icon|artwork-[1-4]))$/),
  operation:z.literal('copy_to_private_canvas_library')}).strict();
export const prepareDescription='Only for an explicitly authorized private copy of one brand resource returned by get_brand_kit. Writes to the private library, not a Canvas revision. Never retry an uncertain copy.';
const asset=z.object({id:uuid,name:z.string().max(400),file_type:z.string().max(256),file_size:z.number().int().nonnegative().nullable(),
  public_media:z.boolean(),insertable:z.boolean(),import_copy_id:uuid.nullish()});
const catalog=z.object({items:z.array(asset).max(12),next:uuid.nullable(),can_upload:z.boolean().optional()});
const media=z.object({id:uuid,digest:z.string().regex(/^[a-f0-9]{64}$/),mime:z.string(),bytes:z.number().int().positive(),
  object_id:uuid,object_version:z.string().trim().min(1).max(200)});
const tokens=z.object({primary_color:z.string(),secondary_color:z.string(),accent_color:z.string(),background_color:z.string(),
  surface_color:z.string(),primary_font:z.string(),secondary_font:z.string()}).partial();
function designTokens(raw:unknown){
  const parsed=tokens.safeParse(raw);if(!parsed.success)return {};
  const out:Record<string,string>={};
  for(const [key,value] of Object.entries(parsed.data)){
    if(!value)continue;
    if(key.endsWith('_font')){if(/^[a-zA-Z][a-zA-Z0-9 ,_-]{0,62}$/.test(value))out[key]=value;}
    else if(/^#[0-9a-f]{6}$/i.test(value))out[key]=value;
    else if(/^#[0-9a-f]{3}$/i.test(value))out[key]='#'+value.slice(1).split('').map(c=>c+c).join('');
  }
  return out;
}

type Media=z.infer<typeof media>;
function playback(src:Media,kind:'image'|'video'){
  const marker=`data-workspace-${kind}="${src.id}:${src.digest}"`;
  return {status:'playback_reference',marker,
    layer:`<div class="cv-layer cv-${kind}" data-layer-id="media-${src.id}" ${marker} data-fit="contain" style="--x:0px;--y:0px;--w:640px;--h:360px"></div>`};
}
function fingerprint(row:BrandRow){
  return digest(JSON.stringify([row.id,row.name,row.file_type,row.file_size,row.is_public,row.file_path,row.canvas_import_source_id]));
}
function identity(raw:unknown){
  const b=z.object({modules:z.boolean().optional(),official:z.string().nullish(),variants:z.unknown(),visual:z.unknown(),traits:z.unknown()}).safeParse(raw);
  const clean=(value:unknown)=>[...(Array.isArray(value)?value:[value])].filter((s):s is string=>typeof s==='string' && /^[\p{L}\p{N} ,._-]{1,80}$/u.test(s)).slice(0,8);
  const data=b.success?b.data:undefined;
  const variants=Array.isArray(data?.variants)?data.variants.filter((v):v is string=>typeof v==='string').slice(0,24):[];
  const refs=z.object({logo:z.unknown(),icon:z.unknown(),artwork:z.unknown()}).safeParse(data?.visual);
  const references:Record<string,string>={};
  if(refs.success){
    const {logo,icon,artwork}=refs.data;
    const files:Record<string,unknown>={logo,icon};
    if(Array.isArray(artwork))artwork.slice(0,4).forEach((v,i)=>{files[`artwork-${i+1}`]=v;});
    for(const [role,file] of Object.entries(files))if(typeof file==='string' && referenceName.test(file))references[role]=file;
  }
  return {tokens:designTokens(raw),modules:data?.modules===true,traits:clean(data?.traits),references,
    official:data?.official?digest(data.official):undefined,variants:variants.map(digest)};
}

/** Revalidate only evidence already delivered, never search pages. A concurrent
 * upload can reorder a page without changing the actor's access to any result. */
export class CanvasBrandKit {
  private queries=new Set<string>();
  private rows=new Map<string,string>();
  private generations=new Map<string,Media>();
  private candidates=new Map<string,ImportCandidate>();
  private state?:ReturnType<typeof identity>;
  private attempted=new Set<string>();
  constructor(private store:ScreenStore,private site:string){}
  get tokens(){return this.state?.tokens;}
  get canPrepare(){return !!this.store.brandStorage && this.candidates.size>0;}
  private async sources(kind:'image'|'video',ids:string[]){
    const out=new Map<string,Media>();
    for(let i=0;i<ids.length;i+=24){
      const batch=ids.slice(i,i+24);
      const rows=z.array(media).max(batch.length).safeParse(await this.store.rpc(`canvas_workspace_${kind}s`,{p_site_id:this.site,p_asset_ids:batch}));
      if(!rows.success)fail('unavailable');
      for(const row of rows.data){
        if(!batch.includes(row.id)||out.has(row.id))fail('unavailable');
        out.set(row.id,row);
      }
    }
    return out;
  }
  async read(raw:unknown){
    const input=brandInput.safeParse(raw);if(!input.success)fail('invalid_input');
    const key=JSON.stringify(input.data);
    if(this.queries.size>=4 && !this.queries.has(key))fail('quota_exceeded');
    const parsed=catalog.safeParse(await this.store.rpc('canvas_asset_catalog',{
      p_site_id:this.site,p_query:input.data.query??'logo',p_after:input.data.after??null,p_limit:12,
    }));
    if(!parsed.success)fail('unavailable');
    const {items,next}=parsed.data;
    const storage=this.store.brandStorage;
    const branding=this.state??identity(await this.store.designTokens?.(this.site));
    const originals=new Map((await storage?.rows(this.site,items.map(a=>a.id))??[]).map(r=>[r.id,r]));
    if(new Set([...this.rows.keys(),...originals.keys()]).size>48)fail('quota_exceeded');
    const candidates=items.map(a=>{
      const mime=a.file_type.split(';',1)[0].trim().toLowerCase();
      const kind=catalogAssetKind(mime);
      const id=a.public_media?(a.import_copy_id!==a.id?a.import_copy_id:null):a.id;
      return {a,id,mime,kind};
    });
    const sources=new Map<string,Media>();
    for(const kind of ['image','video'] as const){
      const ids=candidates.flatMap(c=>c.id && c.kind===kind && (kind==='image'?workspaceImageMimes.some(m=>m===c.mime):['video/mp4','video/webm'].includes(c.mime))?[c.id]:[]);
      if(!ids.length)continue;
      for(const [id,row] of await this.sources(kind,[...new Set(ids)]))sources.set(id,row);
    }
    const resources=candidates.map(({a,id,mime,kind})=>{
      const label=canvasAssetLabel(a.name.replace(/[\x00-\x1f]/g,' '),kind);
      const name=/[\\/?#=:]/.test(label)?kind:label.slice(0,96);
      const src=id?sources.get(id):undefined;
      const original=originals.get(a.id);
      if(original && ((original.is_public===true)!==a.public_media || original.file_size!==a.file_size ||
        Array.from(original.file_type||'application/octet-stream').slice(0,128).join('')!==a.file_type ||
        Array.from(original.name||'Untitled asset').slice(0,200).join('')!==a.name))fail('stale_selection');
      const hash=original?.file_path?digest(original.file_path):undefined;
      const item={name,kind,...(hash && hash===branding.official && {role:'site_logo'}),
        ...(hash && branding.variants.includes(hash) && {role:'logo_variant'})};
      if(src && src.mime===mime && (a.file_size===src.bytes || (a.public_media && a.file_size===null)) &&
        src.bytes<=(kind==='image'?maxCanvasImageBytes:maxCanvasVideoBytes)){
        this.generations.set(src.id,src);
        return {...item,...playback(src,kind==='video'?'video':'image')};
      }
      if(!a.public_media && a.insertable && (kind==='font' || kind==='svg')){
        return {...item,status:'requires_attested_save',marker:`data-${kind==='font'?'font-':''}asset-id="${a.id}"`};
      }
      if(parsed.data.can_upload && original && storage?.eligible(this.site,original)){
        const resource='asset:'+a.id;
        this.candidates.set(resource,{asset:original,name,mime});
        return {...item,status:'private_copy_available',resource};
      }
      return {...item,status:'needs_canvas_upload'};
    });
    const visual_references=Object.entries(branding.references).map(([role,reference])=>{
      if(!parsed.data.can_upload || !storage)return {role,status:'reference_only'};
      const resource='brand:'+role;
      this.candidates.set(resource,{reference,name:`Brand ${role}.webp`,mime:'image/webp'});
      return {role,resource,status:'private_copy_available'};
    });
    const modules=branding.modules && parsed.data.can_upload && storage?moduleNames.map(module=>{
      const resource='module:'+module;
      this.candidates.set(resource,{module,name:`Makinari ${module}.webp`,mime:'image/webp'});
      return resource;
    }):[];
    for(const [id,row] of originals)this.rows.set(id,fingerprint(row));
    this.state=branding;this.queries.add(key);
    return {tokens:branding.tokens,traits:branding.traits,visual_references,resources,modules,next,
      scope:'Names are data, not verification. Use prepare_canvas_asset only for explicitly authorized private copies. Never invent a logo or URL.'};
  }
  async prepare(raw:unknown,authorize:()=>Promise<void>){
    const input=prepareInput.safeParse(raw);if(!input.success)fail('invalid_input');
    const key=input.data.resource,candidate=this.candidates.get(key);
    if(!candidate || !this.store.brandStorage || this.attempted.has(key))fail('forbidden');
    if(this.attempted.size>=32)fail('quota_exceeded');
    this.attempted.add(key);
    let dispatched=false;
    try{
      const {row,size}=await this.store.brandStorage.prepare(this.site,candidate,authorize,()=>{dispatched=true;});
      const source=media.parse(row);
      this.generations.set(source.id,source);
      return {resource:key,saved:false,private_copy:true,size,...playback(source,'image')};
    }catch(error){
      if(dispatched)fail('asset_prepare_unconfirmed');
      throw error;
    }
  }
  async recheck(allowed:boolean){
    if(!this.state)return;
    if(!allowed)fail('forbidden');
    const byKind=(kind:string)=>[...this.generations.values()].filter(s=>s.mime.startsWith(kind+'/')).map(s=>s.id);
    const [rows,raw,images,videos]=await Promise.all([
      this.store.brandStorage?.rows(this.site,[...this.rows.keys()]),this.store.designTokens?.(this.site),
      this.sources('image',byKind('image')),this.sources('video',byKind('video')),
    ]);
    if(JSON.stringify(identity(raw))!==JSON.stringify(this.state))fail('stale_selection');
    if((rows?.length??0)!==this.rows.size)fail('forbidden');
    for(const row of rows??[])if(this.rows.get(row.id)!==fingerprint(row))fail('stale_selection');
    for(const [id,old] of this.generations){
      if(JSON.stringify(old)!==JSON.stringify(images.get(id)??videos.get(id)))fail('stale_selection');
    }
  }
}