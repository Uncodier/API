import { z } from 'zod';
import { capabilities, exactSnapshot } from './collection';
import { cursor, fail, listInput, readInput, sourcePage, uuid, version, ScreenError } from './contract';
import type { ScreenStore } from './store';

const item=z.object({canvas_id:uuid,title:z.string().min(1).max(200),head_version:version});
const page=z.object({items:z.array(item).max(100),next_cursor:cursor.nullable()});
export const titleInput=z.object({title:z.string().trim().min(1).max(200)}).strict();
type Snapshot=Awaited<ReturnType<typeof exactSnapshot>>;
type Pin={id:string;version:number};

/** Only revision digests, references and already-delivered offset ranges are held.
 * No source, titles or excerpt may be sent back to inference after access is lost. */
export class NativeSources {
  readonly listed=new Set<string>();
  private readonly seen=new Map<string,Pin & {digest:string;ranges:[number,number][]}>();
  private readonly resolved=new Map<string,string>();
  private delivered=0;
  active?:Pin;
  constructor(private store:ScreenStore,private site:string,private bound?:Pin,private link?:Pin | {id:string;version?:undefined}) {}
  async row(id:string,v:number|null) {
    const r=await exactSnapshot(this.store,this.site,id,v);
    if(r.archived_at!==null) fail('archived');return r;
  }
  async recheck() {
    if(this.listed.size && !await this.store.visibleCanvases(this.site,[...this.listed])) fail('forbidden');
    for(const r of this.seen.values()) if((await this.row(r.id,r.version)).sha256!==r.digest) fail('stale_selection');
  }
  async caps(){const p=await this.store.rpc('canvas_collection',{p_site_id:this.site,p_limit:1});
    const out=capabilities.safeParse(p?.permissions);if(!out.success)fail('unavailable');return out.data;}
  private remember(ids:string[]) {for(const id of ids)this.listed.add(id);if(this.listed.size>100)fail('quota_exceeded');}
  async list(a:z.infer<typeof listInput>) {
    const limit=a.limit??20;
    const out=page.safeParse(await this.store.rpc('canvas_collection',{p_site_id:this.site,p_query:a.query??'',p_limit:limit,p_status:'active',
      p_before_id:a.cursor?.id??null,p_before_updated_at:a.cursor?.updated_at??null}));
    if(!out.success || out.data.items.length>limit)fail('unavailable');
    this.remember(out.data.items.map(x=>x.canvas_id));return out.data;
  }
  private async titleRows(title:string) {
    const out=z.array(item).max(2).safeParse(await this.store.rpc('native_canvas_title',{p_site_id:this.site,p_title:title}));
    if(!out.success)fail('unavailable');return out.data;
  }
  async resolve(title:string) {
    const rows=await this.titleRows(title);
    if(!rows.length)fail('not_found');this.remember(rows.map(x=>x.canvas_id));
    if(rows.length!==1) return {status:'ambiguous',message:'More than one active Canvas has this title. Ask the user for an editor link; do not choose one.'};
    this.resolved.set(rows[0].canvas_id,title);return {status:'resolved',...rows[0]};
  }
  async read(a:z.infer<typeof readInput>) {
    const pin=this.bound??this.link;
    if(pin && (a.canvas_id!==pin.id || (pin.version && a.version && a.version!==pin.version)))fail('forbidden');
    if(!pin && !this.listed.has(a.canvas_id))fail('not_found');
    if(a.offset && !a.version)fail('invalid_input');
    const r=await this.row(a.canvas_id,a.version??pin?.version??null);
    const out=sourcePage(r,a.offset??0,a.max_chars??8000),key=`${r.canvas_id}:${r.version}`;
    const record=this.seen.get(key)??{id:r.canvas_id,version:r.version,digest:r.sha256,ranges:[]};
    if(r.sha256!==record.digest)fail('stale_selection');
    this.delivered+=Buffer.byteLength(out.html);if(this.delivered>96000 || (!this.seen.has(key) && this.seen.size>=8))fail('quota_exceeded');
    record.ranges.push([out.offset,out.offset+out.html.length]);record.ranges.sort((x,y)=>x[0]-y[0]);
    const merged:[number,number][]=[];
    for(const [start,end] of record.ranges) {const prev=merged.at(-1);if(prev && prev[1]>=start)prev[1]=Math.max(prev[1],end);else merged.push([start,end]);}
    record.ranges=merged;this.seen.set(key,record);this.active={id:r.canvas_id,version:r.version};
    return {...out,head_version:r.head_version};
  }
  private requireRead(row:Snapshot,changes?:{old_text:string}[]) {
    const seen=this.seen.get(`${row.canvas_id}:${row.version}`);
    if(!seen || seen.digest!==row.sha256)fail('stale_selection');
    if(seen.ranges.some(([a,b])=>a===0 && b===row.html.length))return;
    // A patch to a large document is safe without replaying every other byte:
    // require every exact original span to have actually reached this model.
    if(!changes || changes.some(({old_text})=>{const pos=row.html.indexOf(old_text);return pos<0 ||
      row.html.indexOf(old_text,pos+1)!==-1 || !seen.ranges.some(([a,b])=>a<=pos && b>=pos+old_text.length);}))fail('stale_selection');
  }
  async authorize(c:{action:string;canvas_id?:string;version?:number;expected_version?:number;changes?:{old_text:string}[]}) {
    if(c.action==='create'){if(this.bound || this.link)fail('forbidden');return null;}
    const id=c.canvas_id!,v=c.version??c.expected_version!;
    const pin=this.bound??this.link;
    const title=this.resolved.get(id);
    if(pin) {if(pin.id!==id || (pin.version!==undefined && pin.version!==v))fail('forbidden');}
    else {
      if(!title) fail('stale_selection');const matches=await this.titleRows(title);
      if(matches.length!==1 || matches[0].canvas_id!==id)fail('stale_selection');
    }
    const row=await this.row(id,v);
    this.requireRead(row,c.action==='patch'?c.changes:undefined);
    if(c.action!=='clone_version') {
      if(!row.permissions.update)fail('forbidden');
      if(row.head_version!==c.expected_version)throw new ScreenError('version_conflict',row.head_version);
      if(v!==c.expected_version)this.requireRead(await this.row(id,c.expected_version!));
    }
    return pin?null:title!;
  }
}
