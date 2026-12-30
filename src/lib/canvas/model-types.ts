export type CanvasRange = { start: number; end: number }
export type CanvasElement = { id: string | null; tag: string; range: CanvasRange }
export const layerKinds = ['text', 'box', 'image', 'video', 'audio', 'file', 'svg', 'html'] as const
export type CanvasKind = (typeof layerKinds)[number]
export const geometryFields = ['x', 'y', 'w', 'h', 'rotate', 'opacity'] as const
export type GeometryField = (typeof geometryFields)[number]
export type CanvasGeometry = Record<GeometryField, number>
export const easingNames = ['linear', 'ease-in', 'ease-out', 'ease-in-out'] as const
export type CanvasEase = (typeof easingNames)[number]
export type CanvasKey = { t: number; ease?: CanvasEase; easeRange?: [number, number] } & Partial<CanvasGeometry>
export type CanvasLayer = CanvasGeometry & {
  id: string; name: string; kind: CanvasKind; tag: string; editable: boolean; diagnostics: string[]
  text: string | null; textRange: CanvasRange | null; range: CanvasRange
  style: Record<string, string>; attrs: Record<string, string>; elements: CanvasElement[]
  inMs: number; outMs: number; keys: CanvasKey[]; hidden: boolean; locked: boolean; mediaOffsetMs: number
}
export type CanvasDocument = {
  source: string; width: number; height: number; durationMs: number; fps: number; managed: boolean
  layers: CanvasLayer[]; diagnostics: string[]
}
export type CanvasTransition = 'none' | 'fade' | 'slide-up' | 'zoom'
export type CanvasLayerPatch = Partial<CanvasGeometry> & {
  name?: string; text?: string; locked?: boolean; hidden?: boolean; keys?: CanvasKey[]
  inMs?: number; outMs?: number; discardKeys?: boolean; enter?: CanvasTransition; exit?: CanvasTransition
  enterMs?: number; exitMs?: number; effect?: 'none' | 'shadow' | 'blur'; fit?: 'cover' | 'contain'
  style?: Record<string, string>; fontAssetId?: string | null; mediaOffsetMs?: number
}
export type NewCanvasLayer = {
  id: string; kind: CanvasKind; name?: string; text?: string; html?: string; assetId?: string
  inMs?: number; x?: number; y?: number
}

export function validateKeys(keys: unknown, span: number): keys is CanvasKey[] {
  if (!Array.isArray(keys) || keys.length > 256) return false
  const seen = new Set<string>()
  return keys.every(key => {
    if (!key || typeof key !== 'object' || Array.isArray(key) || !Number.isInteger(key.t) || key.t < 0 || key.t >= span) return false
    if (key.ease !== undefined && !easingNames.includes(key.ease)) return false
    if (key.easeRange !== undefined) {
      if (!Array.isArray(key.easeRange) || key.easeRange.length !== 2) return false
      const [start, end] = key.easeRange
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > 1 || start >= end) return false
    }
    let fields = 0
    for (const prop of Object.keys(key)) {
      if (prop === 'ease' || prop === 'easeRange' || prop === 't') continue
      if (!geometryFields.includes(prop as GeometryField) || !validGeometry(prop as GeometryField, key[prop])) return false
      const slot = `${key.t}:${prop}`
      if (seen.has(slot)) return false
      seen.add(slot); fields++
    }
    return fields > 0
  })
}

export function validGeometry(prop: GeometryField, n: number) {
  return Number.isFinite(n) && Math.abs(n) <= 1_000_000 &&
    (prop !== 'w' && prop !== 'h' || n > 0) && (prop !== 'opacity' || n >= 0 && n <= 1)
}

export const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const escapeAttr = (s: string) => escapeText(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;')
export const isObjectId = (s: string) => s.length > 0 && s.length <= 128 && !/[\s\x00-\x1f\x7f]/u.test(s)

/** Same byte count as UTF-8 TextEncoder, also usable in a non-browser parser host. */
export function sourceBytes(source: string) {
  let bytes = 0
  for (const c of source) { const cp = c.codePointAt(0)!; bytes += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4 }
  return bytes
}