import { SourceRanges } from './source-ranges';
import { checkCanvasEdit } from './render-check';
import { z } from 'zod';
import { capabilities, exactSnapshot } from './collection';
import { cursor, fail, listInput, readInput, sourcePage, uuid, version, ScreenError } from './contract';
import type { ScreenStore } from './store';

const item=z.object({canvas_id:uuid,title:z.string().min(1).max(200),head_version:version});
const page=z.object({items:z.array(item).max(100),next_cursor:cursor.nullable()});
export const titleInput=z.object({title:z.string().trim().min(1).max(200)}).strict();

type Pin={id:string;version:number};

/** Only revision digests, references and already-delivered offset ranges are held.
 * No source, titles or excerpt may be sent back to inference after access is lost. */
export class NativeSources {
  readonly listed=new Set<string>();
  // Match editor/collection: enough for a complete 256 KiB source and a
  // second pass, still bounded across all documents in this request.
  private readonly pages=new SourceRanges(524288);
  // Only a fresh, unambiguous selection in this request can precede an effect.
  private selection?:'unresolved' | {item:z.infer<typeof item>;only:boolean};
  active?:Pin;
  private readonly created=new Set<string>();
  saved(id:string,version:number,created:boolean) {
    if(created)this.created.add(id);
    // The session's parsed editor hint shares this pin. Advance its revision
    // only after our own verified write, never to an unrelated current head.
    if(this.bound?.id===id)this.bound.version=version;
    this.active={id,version};
  }
  requirePreviewRead(row:Awaited<ReturnType<NativeSources['row']>>,changes?:{old_text:string}[]) {
    this.pages.requireRead(row,changes);
  }
  constructor(private store:ScreenStore,private site:string,private bound?:Pin,private link?:Pin | {id:string;version?:undefined}) {}
  async row(id:string,v:number|null) {
    const r=await exactSnapshot(this.store,this.site,id,v);
    if(r.archived_at!==null) fail('archived');return r;
  }
  async recheck() {
    if(this.listed.size && !await this.store.visibleCanvases(this.site,[...this.listed])) fail('forbidden');
    for(const r of this.pages.seen.values()) if((await this.row(r.id,r.version)).sha256!==r.digest) fail('stale_selection');
  }
  async caps(){const p=await this.store.rpc('canvas_collection',{p_site_id:this.site,p_limit:1});
    const out=capabilities.safeParse(p?.permissions);if(!out.success)fail('unavailable');return out.data;}
  private remember(ids:string[]) {for(const id of ids)this.listed.add(id);if(this.listed.size>100)fail('quota_exceeded');}
  async list(a:z.infer<typeof listInput>) {
    this.selection=undefined;
    const limit=a.limit??20;
    const out=page.safeParse(await this.store.rpc('canvas_collection',{p_site_id:this.site,p_query:a.query??'',p_limit:limit,p_status:'active',
      p_before_id:a.cursor?.id??null,p_before_updated_at:a.cursor?.updated_at??null}));
    if(!out.success || out.data.items.length>limit)fail('unavailable');
    this.remember(out.data.items.map(x=>x.canvas_id));
    if(!a.query && !a.cursor && !out.data.next_cursor && out.data.items.length===1) {
      this.selection={item:out.data.items[0],only:true};
    } else if(out.data.items.length) {
      this.selection='unresolved';
      return {...out.data,edit_guidance:'Before editing an existing Canvas, call resolve_canvas_by_title with the intended exact title, then read_canvas. If unclear, ask the user.'};
    }
    return out.data;
  }
  private async titleRows(title:string) {
    const out=z.array(item).max(2).safeParse(await this.store.rpc('native_canvas_title',{p_site_id:this.site,p_title:title}));
    if(!out.success)fail('unavailable');return out.data;
  }
  async resolve(title:string) {
    this.selection=undefined;
    const rows=await this.titleRows(title);
    if(!rows.length)fail('not_found');this.remember(rows.map(x=>x.canvas_id));
    if(rows.length!==1) return {status:'ambiguous',message:'More than one active Canvas has this title. Ask the user for an editor link; do not choose one.'};
    this.selection={item:rows[0],only:false};return {status:'resolved',...rows[0]};
  }
  async read(a:z.infer<typeof readInput>) {
    const pin=this.bound??this.link;
    if(pin && (a.canvas_id!==pin.id || (pin.version && a.version && a.version!==pin.version)))fail('forbidden');
    if(!pin && !this.listed.has(a.canvas_id) && !this.created.has(a.canvas_id))fail('not_found');
    if(a.offset && !a.version)fail('invalid_input');
    const r=await this.row(a.canvas_id,a.version??pin?.version??null);
    const out=sourcePage(r,a.offset??0,a.max_chars??8000);
    this.pages.record(r,out);this.active={id:r.canvas_id,version:r.version};
    return {...out,head_version:r.head_version};
  }
  async selected(id:string) {
    return this.created.has(id) || !!await this.selectedTitle(id);
  }
  async selectedTitle(id:string) {
    const selection=this.selection;
    if(!selection || selection==='unresolved' || selection.item.canvas_id!==id || this.active?.id!==id)return;
    const {title}=selection.item;
    if(selection.only) {
      const current=page.safeParse(await this.store.rpc('canvas_collection',{
        p_site_id:this.site,p_status:'active',p_query:'',p_limit:2,p_before_id:null,p_before_updated_at:null,
      }));
      if(!current.success)fail('unavailable');
      if(current.data.next_cursor || current.data.items.length!==1 || current.data.items[0].canvas_id!==id)return;
    }
    const matches=await this.titleRows(title);
    // The snapshot and write CAS check the revision separately. A verified save
    // advances the head before the final media access check.
    if(matches.length===1 && matches[0].canvas_id===id && matches[0].title===title)return title;
  }
  async authorize(c:{action:string;canvas_id?:string;version?:number;expected_version?:number;html?:string;changes?:{old_text:string;new_text:string}[]}) {
    if(c.action==='create'){if(this.bound || this.link)fail('forbidden');checkCanvasEdit(c);return null;}
    const id=c.canvas_id!,v=c.version??c.expected_version!;
    const pin=this.bound??this.link??(this.created.has(id)?{id}:undefined);
    // Discovery permits a read, not an edit. Only a missing selection is
    // correctable here; a previously resolved target that no longer matches is stale.
    if(!pin && this.selection==='unresolved' && this.active?.id===id && this.active.version===v) {
      fail('canvas_selection_required');
    }
    const title=pin?undefined:await this.selectedTitle(id);
    if(pin) {if(pin.id!==id || (pin.version!==undefined && pin.version!==v))fail('forbidden');}
    else if(!title)fail('stale_selection');
    const row=await this.row(id,v);
    this.pages.requireRead(row,c.action==='patch'?c.changes:undefined);
    if(c.action!=='clone_version') {
      if(!row.permissions.update)fail('forbidden');
      if(row.head_version!==c.expected_version)throw new ScreenError('version_conflict',row.head_version);
      if(v!==c.expected_version)this.pages.requireRead(await this.row(id,c.expected_version!));
    }
    checkCanvasEdit(c,row.html);
    return pin?null:title!;
  }
}
