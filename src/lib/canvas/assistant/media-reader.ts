import {createHash} from 'node:crypto';
import {deriveCanvasBindings} from '../binding-manifest';
import {z} from 'zod';
import {fail,uuid,version} from './contract';
import type {ScreenStore} from './store';
const ms=z.number().int().min(0).max(7200000);
const layer=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const cursor=z.string().regex(/^[0-9]{1,7}:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
export const mediaInput=z.object({canvas_id:uuid,version,layer_id:layer,from_ms:ms.optional(),to_ms:ms.optional(),cursor:cursor.optional()}).strict()
  .refine(x=>x.from_ms===undefined || x.to_ms===undefined || x.from_ms<x.to_ms);
const interval=z.object({from_ms:ms,to_ms:ms}).refine(r=>r.to_ms>=r.from_ms);
const originalWindow={window_from_ms:ms.optional(),window_to_ms:ms.optional()};
const times={id:uuid,source_from_ms:ms,source_to_ms:ms,timeline_from_ms:ms,timeline_to_ms:ms};
const item=z.discriminatedUnion('kind',[
  z.object({...times,...originalWindow,kind:z.literal('transcript'),text:z.string().max(1500)}),z.object({...times,...originalWindow,kind:z.literal('topic'),text:z.string().max(800)}),
  z.object({...times,kind:z.literal('frame'),width:z.number().int().min(1).max(768),height:z.number().int().min(1).max(768)}),
]);
const result=z.object({status:z.enum(['queued','processing','ready','partial','blocked','failed']),coverage:z.array(interval).max(32),
  audio:z.enum(['no_audio','present','unknown']).optional(),reason:z.enum(['no_audio','no_speech','unknown_outcome','policy_disabled','daily_limit','route_changed','billing_unavailable','provider_unavailable','source_unavailable','admission_unavailable','frames_failed']).nullable().optional(),
  items:z.array(item).max(24),next_cursor:cursor.nullable()});
function layerIds(html:string):string[] {
  try { return deriveCanvasBindings(html).filter(b=>b.kind==='audio' || b.kind==='video').map(b=>b.layer); }
  catch { return []; } // Invalid or source-only targets must not advertise evidence.
}
/** Read-only RPC (never a job enqueue). It owns clip/trim mapping and current
 * Canvas + source asset + immutable pin checks. Never forward private locators
 * or pixel payloads via the generic JSON tool result. */
export class MediaEvidence {
  private indexed?:{hash:string;layers:string[]};
  private delivered=new Map<string,z.infer<typeof mediaInput>>();
  private sample?:{input:z.infer<typeof mediaInput>;id:string;width:number;height:number;timeline:number};
  constructor(private store:ScreenStore,private site:string) {}
  private async page(a:z.infer<typeof mediaInput>) {
    const value=await this.store.rpc('canvas_media_references',{p_site_id:this.site,p_canvas_id:a.canvas_id,p_version:a.version,p_layer_id:a.layer_id,p_from_ms:a.from_ms??null,p_to_ms:a.to_ms??null,p_cursor:a.cursor??null});
    const safe=result.safeParse(value);if(!safe.success || safe.data.items.some(i=>i.source_to_ms<i.source_from_ms || i.timeline_to_ms<i.timeline_from_ms)) fail('unavailable');
    return safe.data;
  }
  async recheck(enabled:boolean) {
    if(!enabled && this.delivered.size) fail('forbidden');
    for(const a of this.delivered.values()) await this.page({...a,cursor:undefined});
  }
  async available(row:{html:string;sha256:string;canvas_id:string;version:number},selected:string[]) {
    if(this.indexed?.hash!==row.sha256)this.indexed={hash:row.sha256,layers:layerIds(row.html)};
    const layers=this.indexed.layers;
    for(const id of [...new Set([...selected.filter(id=>layers.includes(id)),...layers.slice(0,2)])].slice(0,2)) {
      try { await this.page({canvas_id:row.canvas_id,version:row.version,layer_id:id});return true; }catch{/* Absent/denied/old RPC never advertises a tool. */}
    }
    return false;
  }
  hasFrame(){return !!this.sample;}
  /** Called only at the authorized provider boundary. No pixels are cached in
   * the session, written into tool results, or saved in conversation history. */
  async frame(current:{canvas_id:string;version:number}) {
    const f=this.sample;if(!f || f.input.canvas_id!==current.canvas_id || f.input.version!==current.version)return;
    const raw=await this.store.rpc('canvas_media_frame',{p_site_id:this.site,p_canvas_id:current.canvas_id,p_version:current.version,p_layer_id:f.input.layer_id,p_reference_id:f.id});
    const row=z.object({jpeg:z.string().min(8).max(1398104).regex(/^[A-Za-z0-9+/]+={0,2}$/),sha256:z.string().regex(/^[a-f0-9]{64}$/),width:z.literal(f.width),height:z.literal(f.height)}).safeParse(raw);
    if(!row.success)fail('unavailable');const bytes=Buffer.from(row.data.jpeg,'base64');
    if(bytes.length>1048576 || bytes.readUInt16BE(0)!==0xffd8 || bytes.readUInt16BE(bytes.length-2)!==0xffd9 || createHash('sha256').update(bytes).digest('hex')!==row.data.sha256)fail('unavailable');
    return {id:f.id,timeline_ms:f.timeline,jpeg:row.data.jpeg};
  }
  async read(a:z.infer<typeof mediaInput>,nearMs?:number) {
    if(!this.indexed?.layers.includes(a.layer_id))fail('not_found');
    const evidence=await this.page(a);
    if(this.delivered.size>=10)fail('quota_exceeded');this.delivered.set(JSON.stringify([a.canvas_id,a.version,a.layer_id]),a);
    const frames=evidence.items.filter(i=>i.kind==='frame');
    if(nearMs!==undefined)frames.sort((x,y)=>Math.abs(x.timeline_from_ms-nearMs)-Math.abs(y.timeline_from_ms-nearMs));
    const frame=frames[0];
    this.sample=frame?.kind==='frame'?{input:a,id:frame.id,width:frame.width,height:frame.height,timeline:frame.timeline_from_ms}:undefined;
    return evidence;
  }
}
