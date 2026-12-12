import { assetMarker, fontMarker, htmlNamespace, isAssetId, markerHint, projectionBlocked, svgNamespace } from './html5-source'
import { layerKinds, type CanvasDocument } from './model-types'
import { attr, children, classTokens, complete, parseCanvasDocument, sourceIndex, type ElementNode } from './source-index'

type Kind = 'audio' | 'video' | 'image' | 'svg' | 'file' | 'font'
export type CanvasBinding = { id: string; kind: Kind; layer: string; a: number; b: number; o: number }
export class CanvasBindingError extends Error {
  constructor() { super('invalid_binding'); this.name = 'CanvasBindingError' }
}
function invalid(): never { throw new CanvasBindingError() }

const managedKinds = new Set(layerKinds.map(k => `cv-${k}`))
const childTags: Partial<Record<Kind, string>> = { image: 'img', video: 'video', audio: 'audio', svg: 'img' }

/** Non-executing runtime@1 projection, in layer order. A real marker that is
 * not consumed exactly once invalidates the entire manifest (never a partial
 * pin set). No renderer DTO, URL, diagnostic or source range leaves this API. */
function collectBindings(doc: CanvasDocument): CanvasBinding[] {
  const index = sourceIndex(doc)
  if (!markerHint(doc.source)) return []
  if (index.ambiguous) invalid()
  if (!index.markers.size) return [] // script/style/text/quoted attribute values are not bindings
  const stage = index.stage
  if (!doc.managed || !stage) invalid()
  for (let el: ElementNode | null = stage; el; ) {
    if (el.namespaceURI !== htmlNamespace || projectionBlocked.has(el.tagName)) invalid()
    const p: ElementNode['parentNode'] = el.parentNode
    el = p && 'tagName' in p ? p : null
  }
  const pending = new Set(index.markers), rows: CanvasBinding[] = []
  for (const layer of doc.layers) {
    const root = index.nodes.get(layer)!
    const direct = children(root)
    let id: string | undefined, kind: Kind | undefined
    function consume(el: ElementNode, key: string, role: Kind) {
      const value = attr(el, key), offset = el.sourceCodeLocation?.attrs?.[key]?.startOffset
      if (value === undefined || !isAssetId(value) || offset === undefined || !pending.delete(offset)) invalid()
      const canonical = value.toLowerCase()
      if (id !== undefined && (id !== canonical || kind !== role)) invalid()
      id = canonical; kind = role
    }
    if (attr(root, fontMarker) !== undefined) {
      if (layer.kind !== 'text') invalid()
      consume(root, fontMarker, 'font')
    }
    if (attr(root, assetMarker) !== undefined) {
      if (layer.kind === 'text' || layer.kind === 'html' || layer.kind === 'box') invalid()
      consume(root, assetMarker, layer.kind)
    }
    // Root-only is the editor's normal form. Also recognize one matching
    // direct media child; a redundant identical root marker is one pin, not
    // two jobs. Neither arbitrary descendants nor authored URLs are players.
    const child = direct.length === 1 ? direct[0] : undefined
    if (child && attr(child, assetMarker) !== undefined) {
      const k = layer.kind
      if (k !== 'audio' && k !== 'video' && k !== 'image' && k !== 'svg') invalid()
      if (child.namespaceURI !== htmlNamespace || child.tagName !== childTags[k] || !complete(child, doc.source) ||
        classTokens(child).includes('cv-layer') || child.attrs.some(a => ['data-layer-id','data-in','data-out','data-media-offset-ms'].includes(a.name))) invalid()
      consume(child, assetMarker, k)
    }
    if (!id || !kind) continue
    // data-locked is a user edit lock, not a pin revocation. Source-only is
    // different: ambiguous geometry, keys, bounds or IDs cannot authorize work.
    const svgRoot = layer.kind === 'svg' && root.tagName === 'svg' && root.namespaceURI === svgNamespace
    if (!index.bindingAnchors.has(root) || !/^[A-Za-z0-9_-]{1,128}$/.test(layer.id) ||
      classTokens(root).filter(c => managedKinds.has(c)).length !== 1 || (!svgRoot && root.namespaceURI !== htmlNamespace) ||
      projectionBlocked.has(root.tagName) || root.tagName === 'br') invalid()
    rows.push({ id, kind, layer: layer.id, a: layer.inMs, b: layer.outMs, o: layer.mediaOffsetMs })
  }
  if (pending.size) invalid()
  return rows
}

/** Preview fails closed on stale indexes, budget errors and incomplete plans. */
export function indexedCanvasBindings(doc: CanvasDocument): CanvasBinding[] {
  try { return collectBindings(doc) } catch { throw new CanvasBindingError() }
}
export function deriveCanvasBindings(source: string): CanvasBinding[] {
  try {
    if (typeof source !== 'string') invalid()
    return collectBindings(parseCanvasDocument(source))
  } catch { throw new CanvasBindingError() }
}
