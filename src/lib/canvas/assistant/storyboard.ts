import {z} from 'zod';
import {attr,sourceIndex} from '../source-index';
import type {CanvasDocument} from '../model-types';

// Author-owned semantics travel with the exact version in source, not a new
// database, model history or hidden workflow state. Descriptions are data.
const beat=z.object({
  id:z.string().regex(/^[a-zA-Z][\w-]{0,47}$/),
  from_ms:z.number().int().nonnegative(),to_ms:z.number().int().positive(),
  action:z.string().min(1).max(120),carrier:z.string().max(64).optional(),
  technique:z.enum(['motion','ui','recording','screenshot','simulation','brand','3d','missing']),
}).strict();
const board=z.array(beat).min(1).max(32);
function read(doc:CanvasDocument){
  if(!doc.managed)return;
  const root=sourceIndex(doc).stage;if(!root)return;
  const raw=attr(root,'data-cv-storyboard');if(raw===undefined)return;
  if(raw.length>12000)return null;
  try{
    const shots=board.parse(JSON.parse(raw));
    const ids=new Set<string>();
    for(const [i,shot] of shots.entries()){
      if(ids.has(shot.id) || shot.from_ms>=shot.to_ms || shot.to_ms>doc.durationMs ||
         (i>0 && shots[i-1].to_ms>shot.from_ms))return null;
      ids.add(shot.id);
    }
    return shots;
  }catch{return null;}
}
export function inspectStoryboard(doc:CanvasDocument,previous:CanvasDocument|undefined,warnings:string[]){
  const shots=read(doc),before=previous && read(previous);
  if(shots===null)warnings.push('INVALID_STORYBOARD');
  if(before && !shots)warnings.push('STORYBOARD_REMOVED');
  if(!shots)return;
  if(before && before.some(s=>!shots.some(n=>n.id===s.id && n.from_ms===s.from_ms && n.to_ms===s.to_ms && n.technique===s.technique && n.action===s.action)))warnings.push('REVIEW_BRIEF_CHANGE');
  if(shots.some((s,i)=>s.from_ms!==(i?shots[i-1].to_ms:0)) || shots.at(-1)!.to_ms!==doc.durationMs)warnings.push('STORYBOARD_GAPS');
  return shots.map(shot=>{
    const active=doc.layers.filter(l=>!l.hidden && l.kind!=='audio' && l.inMs<shot.to_ms && l.outMs>shot.from_ms);
    const has=(kind:string)=>active.some(l=>l.kind===kind && (l.attrs['data-asset-id'] || l.attrs[`data-workspace-${kind}`]));
    const missing=shot.technique==='missing' || (shot.technique==='recording' && !has('video')) ||
      (shot.technique==='screenshot' && !has('image')) || (shot.technique==='brand' && !has('image') && !has('svg'));
    return {...shot,active_layers:active.length,missing_reference:missing,
      sample_second:Math.floor((shot.from_ms+shot.to_ms)/2)/1000};
  });
}