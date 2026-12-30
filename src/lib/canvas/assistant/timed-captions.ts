import { z } from 'zod';
import { escapeText, type CanvasDocument, type CanvasLayer } from '../model-types';
import { parseCanvasDocument, sourceIndex } from '../source-index';
import { workspaceMediaReferences } from '../workspace-media-references';
import { fail } from './contract';

const segments = z.array(z.object({start:z.number().finite().nonnegative(),end:z.number().finite().positive(),
  text:z.string().trim().min(1).max(300)})).min(1).max(160);

/** Inventory only the authorized revision. Layer metadata is not proof of audio or a grant. */
export function workspaceVideos(html:string,selected:string[]) {
  const doc=parseCanvasDocument(html), refs=workspaceMediaReferences(doc);
  const all=doc.layers.filter(l=>l.kind==='video');
  const videos=all.filter(l=>!l.hidden);
  const picked=all.filter(v=>selected.includes(v.id));
  const candidates=picked.length?picked.filter(v=>!v.hidden):videos;
  const items=videos.map(clip=>{
    const source=refs.find(r=>r.kind==='video' && r.layer===clip.id);
    const workspace=!!source && html.slice(clip.range.start,clip.range.end).includes(`data-workspace-video="${source.id}:${source.digest}"`);
    return {layer_id:clip.id,name:clip.name.slice(0,96),selected:picked.includes(clip),
      bounds:{x:clip.x,y:clip.y,width:clip.w,height:clip.h},
      timeline_from_ms:clip.inMs,timeline_to_ms:clip.outMs,media_offset_ms:clip.mediaOffsetMs,
      workspace,within_limit:clip.outMs-clip.inMs<=120000};
  });
  return {doc,refs,candidates,items};
}

export function workspaceClip(html:string,layer:string|undefined,selected:string[]) {
  const {doc,refs,candidates,items}=workspaceVideos(html,selected);
  if(!layer && candidates.length>1)fail('clip_ambiguous');
  const clip=layer?candidates.find(l=>l.id===layer):candidates[0];
  const source=refs.find(r=>r.kind==='video' && r.layer===clip?.id);
  if(!clip || !source || !items.find(item=>item.layer_id===clip.id)?.workspace || !doc.managed ||
    !sourceIndex(doc).stage?.sourceCodeLocation?.endTag)fail('clip_unavailable');
  if(clip.outMs-clip.inMs>120000)fail('clip_too_long');
  return {doc,clip,source};
}

// The decoder already trimmed the input to the source offset. The provider's
// zero maps to the first decoded composition millisecond, including stream delay.
type CaptionLine={from:number;to:number;text:string;estimated?:boolean};
export function mapSpeech(raw:unknown,clip:CanvasLayer,duration:number):CaptionLine[] {
  const rows=segments.safeParse(raw);
  if(!rows.success) fail('timing_unavailable');
  let last=clip.inMs;
  const lines=rows.data.map(({start,end,text})=>{
    const from=clip.inMs+Math.round(start*1000),to=clip.inMs+Math.round(end*1000);
    if(from<last || from>=to || to>clip.inMs+duration || to>clip.outMs || text.includes('\0'))fail('timing_unavailable');
    last=to;
    return {from,to,text:text.replace(/\s+/gu,' ')};
  });
  if(Buffer.byteLength(lines.map(l=>l.text).join('\n'))>12000)fail('payload_too_large');
  return lines;
}

// Gear returns the complete text, not word timestamps. Measure activity on
// the exact decoded mono 16 kHz PCM that was sent. These are display cues,
// never evidence of when a particular word was spoken.
export function audioCaptionCues(text:string,pcm:Buffer,clip:CanvasLayer) {
  const frameMs=20, frameBytes=frameMs*32;
  const transcript=text.trim().replace(/\s+/gu,' ');
  if(!transcript || transcript.includes('\0') || Buffer.byteLength(transcript)>12000)fail('timing_unavailable');
  const energy:number[]=[];
  for(let i=0;i<pcm.length;i+=frameBytes){
    const end=Math.min(i+frameBytes,pcm.length);
    let sum=0;
    for(let p=i;p<end;p+=2)sum+=pcm.readInt16LE(p)**2;
    energy.push(Math.sqrt(sum*2/(end-i)));
  }
  const threshold=Math.max(32,Math.max(...energy)*0.04);
  const active=energy.flatMap((rms,i)=>rms>=threshold?[i]:[]);
  if(!active.length)fail('timing_unavailable');

  // Wrap at word boundaries, preferring sentence breaks. Allocate by text
  // length over active frames only, so pauses don't consume reading time.
  const chunks:string[]=[];
  for(const word of transcript.split(' ')){
    const last=chunks.at(-1);
    if(!last || last.length+1+word.length>56 || (last.length>=20 && /[.!?。！？]$/u.test(last)))chunks.push(word);
    else chunks[chunks.length-1]+=` ${word}`;
  }
  if(chunks.length>160 || active.length<chunks.length)fail('timing_unavailable');
  const duration=Math.ceil(pcm.length/32), weight=transcript.length-(chunks.length-1);
  let consumed=0,first=0;
  const cues=chunks.map((chunk,i)=>{
    consumed+=chunk.length;
    const remaining=chunks.length-i-1;
    const target=Math.round(active.length*consumed/weight);
    let next=Math.min(active.length-remaining,Math.max(first+1,target));
    // Prefer a nearby measured pause to a cut mid-utterance. Reserve at
    // least one active frame for each pending caption.
    const radius=Math.min(15,Math.floor((next-first)/3));
    if(remaining)for(let delta=0;delta<=radius;delta++){
      const boundary=[next-delta,next+delta].find(n=>n<=active.length-remaining &&
        (active[n]-active[n-1]-1)*frameMs>=160);
      if(boundary!==undefined){next=boundary;break;}
    }
    const start=active[first]*frameMs;
    const end=Math.min(duration,(active[next-1]+1)*frameMs);
    first=next;
    return {start:start/1000,end:end/1000,text:chunk};
  });
  return mapSpeech(cues,clip,duration).map(line=>({...line,estimated:true}));
}

export function captionSource(doc:CanvasDocument,lines:ReturnType<typeof mapSpeech>,style:'classic'|'bold',seed:string) {
  const end=sourceIndex(doc).stage?.sourceCodeLocation?.endTag?.startOffset;
  if(end===undefined || lines.length+doc.layers.length>512)fail('payload_too_large');
  const w=Math.floor(doc.width*.88),x=Math.floor((doc.width-w)/2),y=Math.floor(doc.height*.70);
  const colors=style==='bold'?'color:#ffeb72;background:#111827ef;font-weight:900':'color:#ffffff;background:#080d19de;font-weight:700';
  const markup=lines.map(({from,to,text,estimated},i)=>{
    const count=Array.from(text).length;
    const font=Math.floor(Math.min(doc.width*.055,doc.height*.065,w/Math.max(1,Math.ceil(count/3)*.65),w/Math.max(...text.split(' ').map(word=>word.length))));
    if(font<1)fail('timing_unavailable');
    const css=`--x:${x}px;--y:${y}px;--w:${w}px;--h:${Math.ceil(font*4.4)}px;${colors};font-family:Arial,sans-serif;font-size:${font}px;line-height:1.2;text-align:center;border-radius:${Math.ceil(font*.35)}px;padding:${Math.ceil(font*.2)}px`;
    const label=estimated?' (approx. sync)':'';
    return `<div class="cv-layer cv-text" data-layer-id="caption-${seed}-${i}" data-name="Caption ${i+1}${label}" data-in="${from}" data-out="${to}" style="${css}">${escapeText(text)}</div>\n`;
  }).join('');
  const html=doc.source.slice(0,end)+markup+doc.source.slice(end);
  if(Buffer.byteLength(html)>262144)fail('payload_too_large');
  const next=parseCanvasDocument(html);
  if(!next.managed || next.layers.length!==doc.layers.length+lines.length || lines.some((line,i)=>{
    const l=next.layers[doc.layers.length+i];
    return !l || l.kind!=='text' || l.id!==`caption-${seed}-${i}` || !l.editable || l.text!==line.text || l.inMs!==line.from || l.outMs!==line.to;
  }) || JSON.stringify(workspaceMediaReferences(doc))!==JSON.stringify(workspaceMediaReferences(next)))fail('invalid_binding');
  return html;
}