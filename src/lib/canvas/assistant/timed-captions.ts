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
export function mapSpeech(raw:unknown,clip:CanvasLayer,duration:number) {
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

export function captionSource(doc:CanvasDocument,lines:ReturnType<typeof mapSpeech>,style:'classic'|'bold',seed:string) {
  const end=sourceIndex(doc).stage?.sourceCodeLocation?.endTag?.startOffset;
  if(end===undefined || lines.length+doc.layers.length>512)fail('payload_too_large');
  const w=Math.floor(doc.width*.88),x=Math.floor((doc.width-w)/2),y=Math.floor(doc.height*.70);
  const colors=style==='bold'?'color:#ffeb72;background:#111827ef;font-weight:900':'color:#ffffff;background:#080d19de;font-weight:700';
  const markup=lines.map(({from,to,text},i)=>{
    const count=Array.from(text).length;
    const font=Math.floor(Math.min(doc.width*.055,doc.height*.065,w/Math.max(1,Math.ceil(count/3)*.65),w/Math.max(...text.split(' ').map(word=>word.length))));
    if(font<1)fail('timing_unavailable');
    const css=`--x:${x}px;--y:${y}px;--w:${w}px;--h:${Math.ceil(font*4.4)}px;${colors};font-family:Arial,sans-serif;font-size:${font}px;line-height:1.2;text-align:center;border-radius:${Math.ceil(font*.35)}px;padding:${Math.ceil(font*.2)}px`;
    return `<div class="cv-layer cv-text" data-layer-id="caption-${seed}-${i}" data-name="Caption ${i+1}" data-in="${from}" data-out="${to}" style="${css}">${escapeText(text)}</div>\n`;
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