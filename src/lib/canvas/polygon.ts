import type { CanvasDocument, CanvasLayer } from './model-types'
import { attr, children, sourceIndex } from './source-index'
import { svgNamespace } from './html5-source'
import { cssDeclaration } from './render-style'

export const minPolygonSides = 3
export const maxPolygonSides = 64
export const polygonFill = '#f7b767'

export function polygonPoints(sides: number) {
  if (!Number.isInteger(sides) || sides < minPolygonSides || sides > maxPolygonSides) {
    throw new Error(`Enter a whole number from ${minPolygonSides} to ${maxPolygonSides}.`)
  }
  return Array.from({ length: sides }, (_, i) => {
    const angle = 2 * Math.PI * i / sides - Math.PI / 2
    return `${(50 + 46 * Math.cos(angle)).toFixed(3)},${(50 + 46 * Math.sin(angle)).toFixed(3)}`
  }).join(' ')
}

function polygonMarkup(points: string, fill = polygonFill) {
  return `<polygon data-cv-polygon="1" points="${points}" fill="${fill}"/>`
}

export const canvasTriangle = `<svg width="100%" height="100%" viewBox="0 0 100 100">${polygonMarkup(polygonPoints(3))}</svg>`

/** Only the generated shape has inspector-editable points and fill slots. */
export function canvasPolygon(doc: CanvasDocument, layer: CanvasLayer) {
  if (layer.kind !== 'svg' || layer.attrs['data-asset-id']) return
  const root = sourceIndex(doc).nodes.get(layer)
  if (!root) return
  const [svg, other] = children(root)
  if (other || svg?.tagName !== 'svg' || svg.namespaceURI !== svgNamespace) return
  const [node, sibling] = children(svg)
  if (sibling || node?.tagName !== 'polygon' || attr(node, 'data-cv-polygon') !== '1') return
  const points = attr(node, 'points') ?? '', fill = attr(node, 'fill') ?? '', loc = node.sourceCodeLocation
  const sides = points.split(' ').length
  if (!loc || sides < minPolygonSides || sides > maxPolygonSides || points !== polygonPoints(sides) ||
      !cssDeclaration('fill', fill) || doc.source.slice(loc.startOffset, loc.endOffset) !== polygonMarkup(points, fill)) return
  return { node, type: 'polygon' as const, sides, fill }
}