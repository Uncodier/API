import { parseCanvasDocument } from '../source-index';
import { indexedCanvasBindings } from '../binding-manifest';
import { workspaceMediaReferences } from '../workspace-media-references';
import { geometryFields, type CanvasLayer } from '../model-types';
import { keyTracks } from '../playhead-budget';
import { sampleCanvasLayer, transitionWindow } from '../runtime';
import { fail } from './contract';
import { inspectStoryboard } from './storyboard';

type Range=[number,number];

function onStage(p:ReturnType<typeof sampleCanvasLayer>,width:number,height:number){
  if(!p.visible || p.opacity<=0)return false;
  const r=p.rotate*Math.PI/180,c=Math.abs(Math.cos(r)),s=Math.abs(Math.sin(r));
  const dx=(p.w*c+p.h*s)*p.scale/2,dy=(p.h*c+p.w*s)*p.scale/2;
  const x=p.x+p.w/2,y=p.y+p.h/2;
  return x+dx>0 && x-dx<width && y+dy>0 && y-dy<height;
}

// Integrate only moving tracks, not every millisecond of a two-hour stage.
// A bounded sample estimates visibility and projected travel at 960px wide.
function visibleIntervals(layer:CanvasLayer,ranges:Range[],width:number,height:number,visible:Range[],perceptible:Range[]){
  const boundaries=[...new Set(ranges.flat())].sort((a,b)=>a-b);
  const scale=960/width;
  for(let i=1;i<boundaries.length;i++){
    const a=boundaries[i-1],b=boundaries[i];
    if(!ranges.some(([from,to])=>from<=a && to>=b))continue;
    const n=Math.min(12,Math.ceil((b-a)/100));
    for(let j=0;j<n;j++){
      const start=Math.round(a+(b-a)*j/n),end=Math.round(a+(b-a)*(j+1)/n);
      const mid=sampleCanvasLayer(layer,Math.floor((start+end)/2));
      if(!onStage(mid,width,height))continue;
      const p=sampleCanvasLayer(layer,start),q=sampleCanvasLayer(layer,end);
      const travel=scale*Math.max(Math.abs(q.x-p.x),Math.abs(q.y-p.y),Math.abs(q.w*q.scale-p.w*p.scale),
        Math.abs(q.h*q.scale-p.h*p.scale),Math.abs(q.rotate-p.rotate)*Math.PI/360*Math.max(mid.w,mid.h));
      const fade=Math.abs(q.opacity-p.opacity);
      if(!travel && !fade)continue;
      visible.push([start,end]);
      if(travel>=0.5 || fade>=0.02)perceptible.push([start,end]);
    }
  }
}

function gaps(duration:number,ranges:Range[]){
  const holds:Range[]=[];
  let cursor=0;
  for(const [a,b] of ranges.sort((x,y)=>x[0]-y[0])){
    if(a>cursor)holds.push([cursor,a]);
    cursor=Math.max(cursor,b);
  }
  if(cursor<duration)holds.push([cursor,duration]);
  return {holds,idle:holds.reduce((n,[a,b])=>n+b-a,0)};
}
// Union per-property movement intervals. A repeated key may represent a hold;
// isolated cuts, hidden layers and the content of a video are not interpolation.
function intervals(layer:CanvasLayer,out:Range[]){
  const {inMs:start,outMs:end}=layer;
  const tracks=keyTracks(layer);
  for(const field of geometryFields){
    let value=layer[field],time=0;
    for(const key of tracks[field]){
      if(key.t>time && key[field]!==value)out.push([start+time,start+key.t]);
      time=key.t;value=key[field]!;
    }
  }
  for(const edge of ['enter','exit'] as const){
    if(!['slide-up','zoom','fade'].includes(layer.attrs[`data-${edge}`]))continue;
    const duration=Math.min(end-start,transitionWindow(layer,edge)-Number(layer.attrs[`data-${edge}-offset-ms`]??0));
    if(duration>0)out.push(edge==='enter'?[start,start+duration]:[end-duration,end]);
  }
}

export function inspectComposition(source:string,seconds:number[]=[],original?:string){
  const doc=parseCanvasDocument(source);
  if(!doc.managed || seconds.some(t=>Math.round(t*1000)>=doc.durationMs))fail('invalid_input');
  const layers=doc.layers.filter(l=>!l.hidden && l.kind!=='audio' && l.inMs<l.outMs);
  const previous=original!==undefined?parseCanvasDocument(original):undefined;
  const originals=new Map(previous?.layers.map(l=>[l.id,previous.source.slice(l.range.start,l.range.end)]));
  const unchanged=new Set(doc.layers.filter(l=>originals.get(l.id)===source.slice(l.range.start,l.range.end)));
  const motion:Range[]=[],visibleMotion:Range[]=[],perceptible:Range[]=[];
  const warnings:string[]=[];
  let bound=0;
  try{
    const refs=workspaceMediaReferences(doc);
    bound=indexedCanvasBindings(doc).length+refs.length;
    if(!refs.length && /data-workspace-(image|video)\s*=/i.test(source))warnings.push('INVALID_WORKSPACE_REFERENCE');
  }catch{warnings.push('INVALID_BINDING');}
  const entrances={fade:0,zoom:0,'slide-up':0};
  let nested=0,keyed=0,exits=0,eased=0;
  for(const l of layers){
    const ranges:Range[]=[];
    intervals(l,ranges);motion.push(...ranges);
    visibleIntervals(l,ranges,doc.width,doc.height,visibleMotion,perceptible);
    const enter=l.attrs['data-enter'];
    if(Object.hasOwn(entrances,enter))entrances[enter as keyof typeof entrances]++;
    if(l.attrs['data-exit'] && l.attrs['data-exit']!=='none')exits++;
    if(l.keys.length)keyed++;
    if(l.keys.some(k=>k.ease && k.ease!=='linear'))eased++;
    if(l.kind==='html' && l.elements.some(e=>['div','span','section','article','p','strong'].includes(e.tag)))nested++;
  }
  const {holds,idle}=gaps(doc.durationMs,motion);
  const visibleIdle=gaps(doc.durationMs,visibleMotion).idle;
  const perceptibleIdle=gaps(doc.durationMs,perceptible).idle;
  const count=(kind:CanvasLayer['kind'])=>layers.filter(l=>l.kind===kind).length;
  const cuts=[...new Set(layers.flatMap(l=>[l.inMs,l.outMs]))].filter(t=>t>0 && t<doc.durationMs).sort((a,b)=>a-b);
  if(!bound)warnings.push('NO_BOUND_ASSETS');
  if(!count('video'))warnings.push('NO_VIDEO_LAYER');
  if(count('text')>=6 && !nested)warnings.push('TEXT_WITHOUT_NESTED_UI');
  if(doc.durationMs>=10000 && perceptibleIdle>doc.durationMs/2)warnings.push('REVIEW_LONG_HOLDS');
  if(visibleIdle-idle>1000)warnings.push('REVIEW_INVISIBLE_MOTION');
  if(keyed>=5 && layers.filter(l=>l.keys.length && l.inMs<doc.durationMs/5).length>keyed*0.65)warnings.push('MOTION_CONCENTRATED_IN_OPENING');
  if(entrances['slide-up']>=4 && 24/doc.height<0.02)warnings.push('SUBTLE_24PX_SLIDES');
  if(doc.diagnostics.length)warnings.push('RUNTIME_DIAGNOSTICS');
  const samples=seconds.map(second=>{
    const ms=Math.round(second*1000),outside:number[]=[],small:number[]=[];
    let visible=0,unchangedVisible=0,animated=0;
    const textBoxes:{index:number;x:number;y:number;w:number;h:number}[]=[];
    const overlaps:[number,number][]=[];
    doc.layers.forEach((l,index)=>{
      if(l.kind==='audio')return;
      const p=sampleCanvasLayer(l,ms);if(!p.visible || p.opacity<=0)return;
      const r=p.rotate*Math.PI/180,c=Math.abs(Math.cos(r)),s=Math.abs(Math.sin(r));
      const w=(p.w*c+p.h*s)*p.scale/2,h=(p.h*c+p.w*s)*p.scale/2;
      const x=p.x+p.w/2,y=p.y+p.h/2;
      if(x<w || y<h || x+w>doc.width || y+h>doc.height)outside.push(index);
      if(!onStage(p,doc.width,doc.height))return;
      visible++;
      if(unchanged.has(l))unchangedVisible++;
      const next=sampleCanvasLayer(l,Math.min(ms+1,l.outMs-1));
      if(geometryFields.some(k=>next[k]!==p[k]) || next.scale!==p.scale)animated++;
      if(l.kind==='text' && l.text?.trim()){
        for(const b of textBoxes){
          if(overlaps.length>=8)break;
          const dx=Math.min(x+w,b.x+b.w)-Math.max(x-w,b.x-b.w);
          const dy=Math.min(y+h,b.y+b.h)-Math.max(y-h,b.y-b.h);
          if(dx>0 && dy>0 && dx*dy>0.8*Math.min(w*h,b.w*b.h))overlaps.push([b.index,index]);
        }
        textBoxes.push({index,x,y,w,h});
      }
      const font=l.style['font-size'];
      if(l.kind==='text' && font?.endsWith('px') && parseFloat(font)*960/doc.width<12)small.push(index);
    });
    return {second,visible,animated,...(previous && {unchanged_visible_markup:unchangedVisible}),
      edge_risk_indices:outside.slice(0,12),small_inline_text_indices:small.slice(0,12),text_box_overlap_risks:overlaps};
  });
  const storyboard=inspectStoryboard(doc,previous,warnings);
  return {stage:{width:doc.width,height:doc.height,duration_ms:doc.durationMs,fps:doc.fps},storyboard,
    layers:{total:doc.layers.length,visual:layers.length,text:count('text'),html:count('html'),nested_html:nested,svg:count('svg'),images:count('image'),video:count('video'),binding_references:bound},
    motion:{keyed,eased,entrances,exits,without_interpolation_ms:idle,longest_holds_ms:holds.sort((a,b)=>(b[1]-b[0])-(a[1]-a[0])).slice(0,8),
      declared_motion_ms:doc.durationMs-idle,estimated_visible_motion_ms:doc.durationMs-visibleIdle,
      estimated_perceptible_motion_ms:doc.durationMs-perceptibleIdle,
      layer_boundaries_ms:cuts.slice(0,80),boundaries_truncated:cuts.length>80},samples,warnings,
    ...(previous && {unchanged_layer_markup:unchanged.size}),
    scope:'Structural only. Declared holds may contain cuts or media. Visibility and travel sampled at 960px width; not pixel or occlusion checks. Unchanged markup ignores global CSS and stacking order. Zero-based indices; overlaps, crops and small text are review hints.'};
}