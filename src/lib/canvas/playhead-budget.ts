// CSS timing curves are sampled identically by the editor inspector and renderer.
// Build immutable per-draft property tracks once; don't rescan/allocate keys on
// every frame of a long composition. The WeakMap holds no session independently.
import { geometryFields, type CanvasKey, type CanvasLayer, type GeometryField } from './model-types'

const compiled = new WeakMap<CanvasKey[], Record<GeometryField, CanvasKey[]>>()
export function keyTracks(layer: CanvasLayer) {
  let tracks = compiled.get(layer.keys)
  if (!tracks) {
    tracks = { x:[],y:[],w:[],h:[],rotate:[],opacity:[] }
    for (const key of layer.keys) for (const field of geometryFields) if (key[field] !== undefined) tracks[field].push(key)
    for (const field of geometryFields) tracks[field].sort((a,b)=>a.t-b.t)
    compiled.set(layer.keys,tracks)
  }
  return tracks
}

export function afterTime(keys: CanvasKey[], time: number) {
  let lo=0,hi=keys.length
  while (lo<hi) { const mid=(lo+hi)>>>1; if(keys[mid].t<=time) lo=mid+1; else hi=mid }
  return lo
}