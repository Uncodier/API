import { SourceRanges } from './source-ranges';
import { checkCanvasEdit } from './render-check';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { fail, readInput, savedReceipt, snapshot, sourcePage, uuid, version, writeInput } from './contract';
import type { ScreenStore } from './store';
const summary=z.string().max(500).optional(), title=z.string().trim().min(1).max(200);
const template=z.object({action:z.literal('create'),title,summary,template:z.literal('starter@1'),width:version.max(16384).optional(),height:version.max(16384).optional(),duration_ms:version.max(7200000).optional(),fps:z.union([z.literal(24),z.literal(25),z.literal(30),z.literal(60)]).optional()}).strict();
const create=z.object({action:z.literal('create'),title,summary,html:writeInput.options[0].shape.html}).strict();
const clone=z.object({action:z.literal('clone_version'),canvas_id:uuid,version,title,summary}).strict();
const restore=z.object({action:z.literal('restore_version'),canvas_id:uuid,version,expected_version:version,summary}).strict();
export type WriteCaps={insert:boolean;update:boolean};
export function collectionWriterSchema(caps:WriteCaps):z.ZodTypeAny {
  const choices:z.ZodTypeAny[]=[...(caps.insert?[template,create,clone]:[]),...(caps.update?[...writeInput.options,restore]:[])];
  return choices.length?z.union(choices as [z.ZodTypeAny,z.ZodTypeAny,...z.ZodTypeAny[]]):z.never();
}
export const capabilities=z.object({insert:z.boolean(),update:z.boolean()});
export async function exactSnapshot(store:ScreenStore,siteId:string,id:string,v:number|null) {
  const row=snapshot.safeParse(await store.rpc('canvas_snapshot',{p_site_id:siteId,p_canvas_id:id,p_version:v}));
  if(!row.success || row.data.canvas_id!==id || row.data.version!==(v??row.data.head_version) || row.data.version>row.data.head_version ||
    Buffer.byteLength(row.data.html)!==row.data.bytes || createHash('sha256').update(row.data.html).digest('hex')!==row.data.sha256) fail('unavailable');
  return row.data;
}
/** Fresh access to previously consumed collection sources is required before
 * re-delivering their contents in a later model step, not just before a write. */
export class CollectionSources {
  private pages=new SourceRanges(524288);
  active?:{id:string;version:number};
  requirePreviewRead(row:Awaited<ReturnType<typeof exactSnapshot>>,changes?:{old_text:string}[]){
    this.pages.requireRead(row,changes);
  }
  constructor(private store:ScreenStore,private site:string) {}
  async recheck() {for(const {id,version,digest} of this.pages.seen.values()) {
    const row=await exactSnapshot(this.store,this.site,id,version);
    if(row.sha256!==digest)fail('stale_selection');
    if(row.archived_at!==null) fail('archived');
  }}
  async read(input:z.infer<typeof readInput>) {
    if(input.offset && !input.version) fail('invalid_input');
    const row=await exactSnapshot(this.store,this.site,input.canvas_id,input.version??null);
    if(row.archived_at!==null) fail('archived');
    const out=sourcePage(row,input.offset??0,input.max_chars??8000);
    this.pages.record(row,out);this.active={id:row.canvas_id,version:row.version};
    return {...out,head_version:row.head_version};
  }
  async validate(input:any,caps:WriteCaps) {
    const parsed=collectionWriterSchema(caps).safeParse(input);if(!parsed.success) fail('invalid_input');
    const c=parsed.data;
    if(c.action==='create')checkCanvasEdit(c);
    else {
      const sourceVersion=c.version??c.expected_version;
      if(!this.pages.seen.has(`${c.canvas_id}:${sourceVersion}`)) fail('stale_selection');
      if(c.expected_version && !this.pages.seen.has(`${c.canvas_id}:${c.expected_version}`)) fail('stale_selection');
      const row=await exactSnapshot(this.store,this.site,c.canvas_id,sourceVersion);
      if(row.archived_at!==null) fail('archived');
      this.pages.requireRead(row,c.action==='patch'?c.changes:undefined);
      if(c.expected_version && c.expected_version!==sourceVersion)this.pages.requireRead(await exactSnapshot(this.store,this.site,c.canvas_id,c.expected_version));
      if(c.action!=='clone_version' && (!row.permissions.update || row.head_version!==c.expected_version)) fail('stale_selection');
      checkCanvasEdit(c,row.html);
    }
    return c;
  }
}
export function collectionReceipt(raw:any,c?:any) {
  // Only the DB response may supply a newly allocated ID. A clone cannot
  // claim the source itself, and new identities must be a changed revision 1.
  if(!uuid.safeParse(raw?.canvas_id).success) fail('unknown_outcome');
  const isNew=c && ['create','clone_version'].includes(c.action);
  if(isNew && (!raw.changed || raw.version!==1 || raw.canvas_id===c.canvas_id)) fail('unknown_outcome');
  return savedReceipt(raw,!c || isNew?raw.canvas_id:c.canvas_id,isNew?undefined:c?.expected_version);
}
