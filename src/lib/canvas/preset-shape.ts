import type { CanvasDocument, CanvasLayer } from './model-types'
import { svgNamespace } from './html5-source'
import { canvasPolygon, polygonFill } from './polygon'
import { cssDeclaration } from './render-style'
import { attr, children, sourceIndex } from './source-index'

const circleMarkup = (fill: string) => `<svg width="100%" height="100%" viewBox="0 0 100 100"><circle cx="50" cy="50" r="44" fill="${fill}"/></svg>`
export const canvasCircle = circleMarkup(polygonFill)
export type CanvasPresetShape = { type: 'circle'; fill: string } | { type: 'polygon'; sides: number; fill: string }

/** The original Circle block predates markers. Recognize its exact geometry, not its display name. */
export function canvasPresetShape(doc: CanvasDocument, layer: CanvasLayer) {
  if (layer.kind !== 'svg' || layer.attrs['data-asset-id']) return
  const polygon = canvasPolygon(doc, layer)
  if (polygon) return polygon
  const root = sourceIndex(doc).nodes.get(layer)
  if (!root) return
  const [svg, other] = children(root)
  if (other || svg?.tagName !== 'svg' || svg.namespaceURI !== svgNamespace) return
  const [node] = children(svg), loc = svg.sourceCodeLocation
  const fill = node?.tagName === 'circle' ? attr(node, 'fill') ?? '' : ''
  if (!loc || !node || !cssDeclaration('fill', fill) ||
      doc.source.slice(loc.startOffset, loc.endOffset) !== circleMarkup(fill)) return
  return { node, type: 'circle' as const, fill }
}