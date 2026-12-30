import type { DefaultTreeAdapterTypes as Tree } from 'parse5'
import { htmlNamespace, htmlVoids, parseCanvasHtml } from './html5-source'
import { declarations } from './declarations'
import { geometryFields, isObjectId, layerKinds, sourceBytes, validGeometry, validateKeys, type CanvasDocument, type CanvasGeometry, type CanvasLayer, type CanvasRange } from './model-types'

export { htmlNamespace } from './html5-source'
export type ElementNode = Tree.Element
export const attr = (node: ElementNode, key: string) => node.attrs.find(a => a.name === key)?.value
export const classTokens = (node: ElementNode) => (attr(node, 'class') ?? '').split(/[\t\n\f\r ]+/)
const hasClass = (node: ElementNode, cls: string) => classTokens(node).includes(cls)
export const children = (node: Tree.ParentNode) => node.childNodes.filter((child): child is ElementNode => 'tagName' in child)
export const rangeOf = (loc?: { startOffset: number; endOffset: number } | null): CanvasRange | null => loc ? { start: loc.startOffset, end: loc.endOffset } : null

export function descendants(root: Tree.ParentNode) {
  const list: ElementNode[] = [], stack = children(root).reverse()
  while (stack.length) {
    const node = stack.pop()!
    list.push(node)
    for (let i = node.childNodes.length - 1; i >= 0; i--) {
      const child = node.childNodes[i]
      if ('tagName' in child) stack.push(child)
    }
  }
  return list
}

const noControls = new Set('head html body textarea title script style template noscript iframe frame object embed form link base meta plaintext xmp noembed noframes'.split(' '))
export function complete(node: ElementNode, source: string) {
  const loc = node.sourceCodeLocation
  return !!loc?.startTag && (!!loc.endTag || htmlVoids.has(node.tagName) && node.namespaceURI === htmlNamespace ||
    node.namespaceURI !== htmlNamespace && source.slice(loc.startTag.endOffset - 2, loc.startTag.endOffset) === '/>')
}
function boundedInt(s: string | undefined, fallback: number, min: number, max: number) {
  if (s === undefined) return fallback
  return /^\d+$/.test(s) && Number(s) >= min && Number(s) <= max ? Number(s) : NaN
}

type SourceIndex = { source: string; tree: Tree.Document; body?: ElementNode; stage?: ElementNode; nodes: Map<CanvasLayer, ElementNode>; stages: number; markers: ReadonlySet<number>; bindingAnchors: Set<ElementNode>; ambiguous: boolean }
const indexes = new WeakMap<CanvasDocument, SourceIndex>()
export function sourceIndex(doc: CanvasDocument) {
  const index = indexes.get(doc)
  if (!index || index.source !== doc.source) throw new Error('The source changed. Re-index the draft before editing.')
  return index
}

function textSlot(node: ElementNode, nested: ElementNode[]) {
  const candidates: Tree.TextNode[] = []
  for (const parent of [node, ...nested]) {
    if (!['span','strong','b','em','i','u','s','small','sub','sup','mark','div','p','h1','h2','h3','h4','h5','h6'].includes(parent.tagName)) return null
    for (const child of parent.childNodes) if (child.nodeName === '#text' && 'value' in child && (child.value.trim() || node.childNodes.length === 1)) candidates.push(child)
  }
  if (!node.childNodes.length && node.sourceCodeLocation?.endTag) {
    const start = node.sourceCodeLocation.endTag.startOffset
    return { text: '', range: { start, end: start } }
  }
  const range = candidates.length === 1 && rangeOf(candidates[0].sourceCodeLocation)
  return range ? { text: candidates[0].value, range } : null
}

function readLayer(doc: CanvasDocument, node: ElementNode, counts: Map<string,number>, badOffsets: number[], sheetOverrides: boolean) {
  const attrs: Record<string,string> = Object.fromEntries(node.attrs.map(a => [a.name,a.value]))
  const id = attrs['data-layer-id'] ?? '', kind = layerKinds.find(k => hasClass(node, `cv-${k}`)) ?? 'html'
  const name = attrs['data-name'] || id || 'Unnamed layer', errors: string[] = []
  const loc = node.sourceCodeLocation, range = rangeOf(loc) ?? { start: 0, end: 0 }
  const { style, editable: clearStyle } = declarations(attrs.style || '')
  if (!isObjectId(id) || counts.get(id) !== 1) errors.push('Missing or duplicate layer ID.')
  if (noControls.has(node.tagName)) errors.push('This element is source-only.')
  if (!complete(node, doc.source) || !loc?.startTag || badOffsets.some(n => n >= range.start && n <= loc.startTag!.endOffset)) errors.push('Ambiguous source tag or attributes.')
  if (!clearStyle) errors.push('Ambiguous inline style. Use Source.')
  const customLayout = sheetOverrides || Object.keys(style).some(p => /^(position|display|top|left|right|bottom|inset(?:-.+)?|width|height|transform|translate|scale|rotate|opacity|z-index|animation(?:-.+)?|transition(?:-.+)?)$/.test(p))
  const geometry: CanvasGeometry = { x: 0, y: 0, w: 100, h: 100, rotate: 0, opacity: 1 }
  for (const field of geometryFields) {
    const raw = style[`--${field}`]
    if (raw === undefined) continue
    const m = /^(-?(?:\d+(?:\.\d+)?|\.\d+))(px|deg)?$/i.exec(raw)
    if (!m || !validGeometry(field, Number(m[1])) || (m[2] || '') !== (field === 'rotate' ? 'deg' : field === 'opacity' ? '' : 'px') && !(m[2] === undefined && Number(m[1]) === 0)) {
      errors.push(`Unsupported --${field} value.`); continue
    }
    geometry[field] = Number(m[1])
  }
  const inMs = boundedInt(attrs['data-in'], 0, 0, doc.durationMs), outMs = boundedInt(attrs['data-out'], doc.durationMs, 1, doc.durationMs)
  const mediaOffsetMs = boundedInt(attrs['data-media-offset-ms'], 0, 0, 86400000)
  if (!(inMs < outMs) || !Number.isFinite(mediaOffsetMs)) errors.push('Invalid clip timing.')
  let keyData: unknown = []
  if (attrs['data-keys'] !== undefined) { try { keyData = JSON.parse(attrs['data-keys']) } catch { keyData = null } }
  const keys = validateKeys(keyData, outMs - inMs) ? keyData : null
  if (!keys) errors.push('Invalid or conflicting clip-local keys.')
  for (const end of ['enter','exit']) {
    if (!['none','fade','slide-up','zoom'].includes(attrs[`data-${end}`] ?? 'none') ||
      !Number.isFinite(boundedInt(attrs[`data-${end}-ms`], 0, 0, 7200000)) ||
      !Number.isFinite(boundedInt(attrs[`data-${end}-offset-ms`], 0, 0, 7200000))) errors.push('Unsupported transition.')
  }
  const nested = descendants(node)
  const slot = kind === 'text' ? textSlot(node, nested) : null
  if (slot && (slot.range.start < range.start || slot.range.end > range.end)) errors.push('Ambiguous text source range.')
  const ids = new Map<string, number>()
  for (const el of nested) { const id = attr(el,'data-element-id'); if (id) ids.set(id, (ids.get(id) ?? 0) + 1) }
  const elements = nested.flatMap(el => {
    const r = rangeOf(el.sourceCodeLocation), id = attr(el,'data-element-id')
    return r && complete(el,doc.source) && r.start >= range.start && r.end <= range.end ? [{ id: id && isObjectId(id) && ids.get(id) === 1 ? id : null, tag: el.tagName, range: r }] : []
  })
  // CSS can disable safe *geometry editing* without changing which actual
  // element owns the private source or its timeline. Keep the inspector locked;
  // do not make an unrelated stylesheet's width/position a global asset veto.
  const bindingAnchor = !errors.length
  if (customLayout) errors.push('Custom CSS may override managed geometry; use Source.')
  const layer: CanvasLayer = { ...geometry, id, name, kind, tag: node.tagName, range, elements, attrs, style,
    inMs, outMs, mediaOffsetMs, keys: keys ?? [], editable: !errors.length, diagnostics: errors,
    locked: attrs['data-locked'] === 'true', hidden: attrs['data-hidden'] === 'true', text: slot?.text ?? null, textRange: slot?.range ?? null }
  return { layer, bindingAnchor }
}

/** Parse without DOM APIs. Offset units are JS string offsets, not UTF-8 byte offsets. */
export function parseCanvasDocument(source: string): CanvasDocument {
  const doc: CanvasDocument = { source, managed: false, width: 1920, height: 1080, fps: 30, durationMs: 5000, layers: [], diagnostics: [] }
  if (source.length > 262144 || sourceBytes(source) > 262144) {
    doc.diagnostics.push('The draft exceeds the 256 KiB Canvas limit. Reduce it in Source.'); return doc
  }
  let parsed: ReturnType<typeof parseCanvasHtml>
  try { parsed = parseCanvasHtml(source) }
  catch { doc.diagnostics.push('Source exceeds the HTML parser budget or cannot be indexed.'); return doc }
  const { tree, duplicateOffsets: badOffsets, markers, ambiguous } = parsed
  const all = descendants(tree), stages = all.filter(n => n.namespaceURI === htmlNamespace && hasClass(n, 'cv-stage'))
  const index: SourceIndex = { source, tree, markers, ambiguous, body: all.find(n => n.tagName === 'body' && n.namespaceURI === htmlNamespace), stages: stages.length, nodes: new Map(), bindingAnchors: new Set() }
  indexes.set(doc, index)
  if (all.length > 12000) { doc.diagnostics.push('Too many elements for visual editing. Use Source.'); return doc }
  if (all.some(el => el.tagName === 'script')) doc.diagnostics.push('Authored scripts are preserved in Source and disabled in Design and Preview.')
  if (stages.length !== 1) { doc.diagnostics.push(stages.length ? 'Multiple stages are ambiguous; use Source.' : 'No managed layers.'); return doc }
  const stage = stages[0], loc = stage.sourceCodeLocation
  if (noControls.has(stage.tagName) || !loc?.startTag || !loc.endTag || badOffsets.some(n => n >= loc.startOffset && n <= loc.startTag!.endOffset) || attr(stage,'data-cv-runtime') !== '1') {
    doc.diagnostics.push('Missing, unsupported or ambiguous stage/runtime. Use Source.'); return doc
  }
  const w = boundedInt(attr(stage,'data-width'), NaN, 1, 16384), h = boundedInt(attr(stage,'data-height'), NaN, 1, 16384)
  const d = boundedInt(attr(stage,'data-duration-ms'), NaN, 1, 7200000), fps = boundedInt(attr(stage,'data-fps'), 30, 24, 60)
  if (![w,h,d].every(Number.isFinite) || ![24,25,30,60].includes(fps)) { doc.diagnostics.push('Invalid stage dimensions or timing. Use Source.'); return doc }
  const managed = children(stage).filter(n => hasClass(n,'cv-layer'))
  if (managed.length > 512) { doc.diagnostics.push('More than 512 layers. Use Source.'); return doc }
  Object.assign(doc, { managed: true, width: w, height: h, durationMs: d, fps }); index.stage = stage
  const counts = new Map<string,number>()
  for (const el of managed) { const id = attr(el,'data-layer-id') || ''; counts.set(id, (counts.get(id) ?? 0)+1) }
  const sheetOverrides = all.some(el => el.tagName === 'style' && el.childNodes.some(n => 'value' in n && /(?:^|[;{])\s*(?:--(?:x|y|w|h|opacity|rotate)|all|position|left|top|transform|width|height|animation[^:;{}]*)\s*:/i.test(n.value)))
  // HTML error-recovery (adoption agency / foster parenting) can move siblings in
  // the parsed tree. Never use a subtree range that includes a different sibling.
  let end = loc.startTag.endOffset
  const contentEnd = loc.endTag.startOffset
  for (const child of stage.childNodes) {
    const r = child.sourceCodeLocation
    if (r && r.startOffset >= end && r.endOffset >= r.startOffset && r.endOffset <= contentEnd) { end=r.endOffset; continue }
    doc.managed=false;index.stage=undefined;doc.diagnostics.push('Repaired or overlapping stage source. Use Source.');return doc
  }
  end = loc.startTag.endOffset
  for (const el of managed) {
    const { layer, bindingAnchor } = readLayer(doc, el, counts, badOffsets, sheetOverrides)
    if (bindingAnchor) index.bindingAnchors.add(el)
    if (layer.range.start < end || layer.range.end > loc.endTag.startOffset) {
      doc.managed = false; doc.layers = []; index.stage = undefined; doc.diagnostics.push('Overlapping source ranges. Use Source.'); return doc
    }
    end = layer.range.end; doc.layers.push(layer); index.nodes.set(layer, el)
    doc.diagnostics.push(...layer.diagnostics.map(e => `${layer.name}: ${e}`))
  }
  if (!managed.length) doc.diagnostics.push('No managed layers.')
  return doc
}