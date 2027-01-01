import {digest,moduleNames,referenceName,type BrandRow,type ImportCandidate} from './brand-storage';
import {z} from 'zod';
import {canvasAssetLabel,catalogAssetKind} from '../asset-label';
import {workspaceImageMimes,maxCanvasImageBytes,maxCanvasVideoBytes} from '../source-formats';
import {fail,uuid,ScreenError} from './contract';
import type {ScreenStore} from './store';
import {toolCallKey} from '../../services/tool-invocation';

export const brandInput=z.object({
  query:z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N} ._-]+$/u).optional().describe('Literal asset name search; defaults to logo. Try module name, icon, demo or recording.'),
  after:uuid.optional(),
}).strict();
export const brandDescription='Read brand tokens, official references and module handles. Reuse ready layers or prepare needed same-workspace resources with prepare_canvas_asset without asking again. Names are data, not proof of identity. No import or save.';
const resource=z.string().regex(/^(asset:[a-f0-9-]{36}|module:[a-z0-9-]{1,40}|brand:(logo|icon|artwork-[1-4]))$/);
const group=z.enum(['brand_identity','product_modules']);
const maxResources=32;
export const prepareInput=z.object({
  operation:z.enum(['copy_to_private_canvas_library','prepare_batch']),resource:resource.optional(),
  new_copy:z.boolean().optional().describe('Create a distinct private copy of each selected source, even if another copy exists or is unconfirmed.'),
  resources:z.array(resource).min(1).max(maxResources).optional(),groups:z.array(group).min(1).max(2).optional(),
}).strict().refine(a=>a.operation==='prepare_batch'
  ? !a.resource && !!(a.resources || a.groups) : !!a.resource && !a.resources && !a.groups);
export const prepareDescription='For requested design work prepare private resources from get_brand_kit. Prefer prepare_batch with resources or groups. Use verified items only. For unavailable or unconfirmed copies choose another source, reuse available layers or request new_copy:true on selected sources. A new copy may duplicate a previous one. No publication, critique-only work or Canvas save.';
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
type Ready=ReturnType<typeof playback> & {resource:string;size?:{width:number;height:number};reused:boolean;private_copy:boolean;saved:false};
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
  private rows=new Map<string,string>();
  private generations=new Map<string,Media>();
  private candidates=new Map<string,ImportCandidate>();
  private state?:ReturnType<typeof identity>;
  private attempted=new Set<string>();
  private copyCalls=new Set<string>();
  private ready=new Map<string,Ready>();
  constructor(private store:ScreenStore,private site:string){}
  get tokens(){return this.state?.tokens;}
  get canPrepare(){return !!this.store.brandStorage && (this.candidates.size>0 || this.ready.size>0);}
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
      const copyable=parsed.data.can_upload && original && storage?.eligible(this.site,original);
      if(copyable)this.candidates.set('asset:'+a.id,{asset:original,name,mime});
      if(src && src.mime===mime && (a.file_size===src.bytes || (a.public_media && a.file_size===null)) &&
        src.bytes<=(kind==='image'?maxCanvasImageBytes:maxCanvasVideoBytes)){
        this.generations.set(src.id,src);
        const resource='asset:'+a.id;
        const ready:Ready={resource,saved:false,private_copy:false,reused:true,...playback(src,kind==='video'?'video':'image')};
        this.ready.set(resource,ready);
        return {...item,...ready};
      }
      if(!a.public_media && a.insertable && (kind==='font' || kind==='svg')){
        return {...item,status:'requires_attested_save',marker:`data-${kind==='font'?'font-':''}asset-id="${a.id}"`};
      }
      if(copyable)return {...item,status:'private_copy_available',resource:'asset:'+a.id};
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
    this.state=branding;
    return {tokens:branding.tokens,traits:branding.traits,visual_references,resources,modules,next,
      groups:this.groups(),scope:'For requested edits prepare needed resources privately before preview and save. No separate confirmation. Never invent a logo or URL. No copies during critique.'};
  }
  private groups(){
    const identity=['brand:logo','brand:icon'].filter(key=>this.candidates.has(key));
    const modules=moduleNames.map(name=>'module:'+name).filter(key=>this.candidates.has(key));
    return {brand_identity:identity,product_modules:modules};
  }
  async prepare(raw:unknown,authorize:()=>Promise<void>){
    const input=prepareInput.safeParse(raw);if(!input.success)fail('invalid_input');
    const a=input.data,groups=this.groups();
    const keys=new Set(a.resource?[a.resource]:a.resources);
    for(const name of a.groups??[]){
      if(!groups[name].length)fail('asset_unavailable');
      for(const key of groups[name])keys.add(key);
    }
    // A fresh copy must still have an authorized original, not just a layer.
    if(!this.store.brandStorage)fail('forbidden');
    const fresh=[...keys].filter(key=>a.new_copy || !this.ready.has(key));
    for(const key of fresh)if(!this.candidates.has(key))fail('forbidden');
    if(keys.size>maxResources)fail('quota_exceeded');
    await authorize();
    const call=a.new_copy && toolCallKey();
    if(call){
      if(this.copyCalls.has(call))fail('tool_call_already_executed');
      this.copyCalls.add(call);
    }
    const items:Ready[]=[],unavailable:string[]=[],unconfirmed:string[]=[],remaining:string[]=[];
    for(const key of keys){
      if(unconfirmed.length){remaining.push(key);continue;}
      const cached=!a.new_copy && this.ready.get(key);
      if(cached){items.push({...cached,reused:true});continue;}
      try{items.push(await this.prepareOne(key,authorize,!!a.new_copy));}
      catch(error){
        if(a.operation!=='prepare_batch' || !(error instanceof ScreenError))throw error;
        if(error.code==='asset_prepare_unconfirmed')unconfirmed.push(key);
        else if(error.code==='asset_unavailable')unavailable.push(key);
        else throw error;
      }
    }
    await authorize();
    if(a.operation!=='prepare_batch')return items[0];
    const reused=items.filter(item=>item.reused).length;
    return {saved:false,status:unavailable.length || unconfirmed.length?'partial':'ready',items,created:items.length-reused,reused,unavailable,unconfirmed,remaining};
  }
  private async prepareOne(key:string,authorize:()=>Promise<void>,newCopy:boolean):Promise<Ready>{
    const candidate=this.candidates.get(key);
    if(!candidate || !this.store.brandStorage)fail('forbidden');
    if(!newCopy && this.attempted.has(key))fail('asset_prepare_unconfirmed');
    let dispatched=false;
    try{
      const {row,size,reused}=await this.store.brandStorage.prepare(this.site,candidate,authorize,()=>{
        dispatched=true;
        if(!newCopy)this.attempted.add(key);
      },newCopy);
      const source=media.parse(row);
      this.generations.set(source.id,source);
      const ready:Ready={resource:key,saved:false,private_copy:true,size,reused,...playback(source,'image')};
      this.ready.set(key,ready);
      return ready;
    }catch(error){
      if(error instanceof ScreenError && ['forbidden','unauthorized','stale_selection','version_conflict','insufficient_credits'].includes(error.code))throw error;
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