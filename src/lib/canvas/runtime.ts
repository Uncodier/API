import { geometryFields, type CanvasEase, type CanvasGeometry, type CanvasKey, type CanvasLayer } from './model-types'
import { afterTime, keyTracks } from './playhead-budget'

// CSS cubic-bezier timing: solve x(u)=elapsed before evaluating y(u).
function eased(f: number, ease: CanvasEase = 'linear') {
  if (f <= 0 || f >= 1 || ease === 'linear') return f
  const x1 = ease === 'ease-out' ? 0 : 0.42, x2 = ease === 'ease-in' ? 1 : 0.58
  let lo = 0, hi = 1
  for (let i = 0; i < 22; i++) {
    const u = (lo + hi) / 2, v = 1-u
    if (3*v*v*u*x1 + 3*v*u*u*x2 + u*u*u < f) lo = u; else hi = u
  }
  const u = (lo+hi)/2
  return (3 - 2*u)*u*u
}

function keyProgress(f: number, key: CanvasKey) {
  if (!key.easeRange || !key.ease || key.ease === 'linear' || f <= 0 || f >= 1) return eased(f,key.ease)
  const [start,end] = key.easeRange, a = eased(start,key.ease), b = eased(end,key.ease)
  return b > a ? (eased(start+(end-start)*f,key.ease)-a)/(b-a) : f
}

/** Editable pose, before temporary entrance/exit effects are applied. */
export function sampleCanvasGeometry(layer: CanvasLayer, timeMs: number): CanvasGeometry {
  const local = Math.max(0, Math.min(layer.outMs-layer.inMs, timeMs-layer.inMs))
  const geometry: CanvasGeometry = { x: layer.x, y: layer.y, w: layer.w, h: layer.h, rotate: layer.rotate, opacity: layer.opacity }
  if (layer.keys.length) {
    const tracks=keyTracks(layer)
    for (const field of geometryFields) {
      const keys=tracks[field]; if(!keys.length)continue
      const index=afterTime(keys,local), before=keys[index-1], after=keys[index]
      const start=before?.t ?? 0, a=before?.[field] ?? layer[field]
      geometry[field]=after ? a+(after[field]!-a)*keyProgress((local-start)/(after.t-start),after) : a
    }
  }
  return geometry
}

/** Stateless sampling. Both scrubbing and playback use the same local time. */
export function transitionWindow(layer: CanvasLayer, edge: 'enter'|'exit') {
  const window = Number(layer.attrs[`data-${edge}-ms`] || 0), offset = layer.attrs[`data-${edge}-offset-ms`]
  return offset === undefined ? Math.min(layer.outMs-layer.inMs,window) : window
}

export function sampleCanvasLayer(layer: CanvasLayer, timeMs: number) {
  const geometry = sampleCanvasGeometry(layer,timeMs)
  const span = layer.outMs-layer.inMs, local = Math.max(0,Math.min(span,timeMs-layer.inMs))
  let scale = 1
  for (const edge of ['enter','exit'] as const) {
    const window = transitionWindow(layer,edge)
    if (!(window > 0)) continue
    const offset = Number(layer.attrs[`data-${edge}-offset-ms`] || 0)
    const f = Math.max(0,Math.min(1,((edge === 'enter' ? local : span-local)+offset)/window))
    switch (layer.attrs[`data-${edge}`]) {
      case 'fade': geometry.opacity *= f; break
      case 'slide-up': geometry.y += 24*(1-f)*(edge === 'enter' ? 1 : -1); break
      case 'zoom': scale *= 0.95+0.05*f; break
    }
  }
  return { ...geometry, scale, visible: !layer.hidden && timeMs >= layer.inMs && timeMs < layer.outMs,
    mediaSeconds: (local+layer.mediaOffsetMs)/1000 }
}

export function stepCanvasFrame(timeMs: number, direction: -1 | 1, fps: number, durationMs: number) {
  const frame = Math.round(timeMs * fps / 1000) + direction
  return Math.max(0, Math.min(durationMs, Math.round(frame * 1000 / fps)))
}