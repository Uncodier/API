import { fail, snapshot, sourcePage } from './contract';
import type { z } from 'zod';

type Snapshot=z.infer<typeof snapshot>;

/** Track delivered UTF-16 spans, never retain the source itself. */
export class SourceRanges {
  readonly seen=new Map<string,{id:string;version:number;digest:string;ranges:[number,number][]}>();
  private delivered=0;
  constructor(private limit=96000) {}
  record(r:Snapshot,out:ReturnType<typeof sourcePage>) {
    const key=`${r.canvas_id}:${r.version}`;
    const record=this.seen.get(key)??{id:r.canvas_id,version:r.version,digest:r.sha256,ranges:[]};
    if(r.sha256!==record.digest)fail('stale_selection');
    const size=Buffer.byteLength(out.html);if(this.delivered+size>this.limit || (!this.seen.has(key) && this.seen.size>=8))fail('quota_exceeded');
    this.delivered+=size;record.ranges.push([out.offset,out.offset+out.html.length]);record.ranges.sort((x,y)=>x[0]-y[0]);
    const merged:[number,number][]=[];
    for(const [start,end] of record.ranges) {const prev=merged.at(-1);if(prev && prev[1]>=start)prev[1]=Math.max(prev[1],end);else merged.push([start,end]);}
    record.ranges=merged;this.seen.set(key,record);
  }
  requireRead(row:Snapshot,changes?:{old_text:string}[]) {
    const seen=this.seen.get(`${row.canvas_id}:${row.version}`);
    if(!seen || seen.digest!==row.sha256)fail('stale_selection');
    if(seen.ranges.some(([a,b])=>a===0 && b===row.html.length))return;
    // A patch to a large document is safe without replaying every other byte:
    // require every exact original span to have actually reached this model.
    if(!changes || changes.some(({old_text})=>{const pos=row.html.indexOf(old_text);return pos<0 ||
      row.html.indexOf(old_text,pos+1)!==-1 || !seen.ranges.some(([a,b])=>a<=pos && b>=pos+old_text.length);}))fail('stale_selection');
  }
}
