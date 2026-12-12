import { parse, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import type { ScreenContextHint } from './screen-context'

function attr(el: Tree.Element, name: string) { return el.attrs.find(a => a.name === name)?.value }
function children(node: Tree.ParentNode) { return node.childNodes.filter((n): n is Tree.Element => 'tagName' in n) }
function descendants(root: Tree.ParentNode) {
  const all: Tree.Element[] = [], stack = children(root).reverse()
  while (stack.length) {
    const el = stack.pop()!
    all.push(el)
    for (let i = el.childNodes.length - 1; i >= 0; i--) { const n = el.childNodes[i]; if ('tagName' in n) stack.push(n) }
  }
  return all
}
const hasClass = (el: Tree.Element, name: string) => (attr(el,'class') ?? '').split(/\s+/).includes(name)
function one(matches: Tree.Element[]) {
  if (matches.length !== 1) throw new Error('The selected object cannot be resolved in this revision.')
  return matches[0]
}
function summary(el: Tree.Element) {
  const raw = attr(el, 'data-name') ?? el.tagName
  const label = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 96)
  const properties: Record<string, string> = {}
  for (const declaration of (attr(el, 'style') ?? '').split(';')) {
    const match = /^\s*(--[xywh]|--opacity|--rotate|font-size)\s*:\s*(-?\d+(?:\.\d+)?(?:px|deg|%)?)\s*$/.exec(declaration)
    if (match) properties[match[1]] = match[2]
  }
  for (const key of ['data-in', 'data-out', 'data-media-offset-ms']) {
    const value = attr(el, key)
    if (value && /^\d{1,8}$/.test(value)) properties[key] = value
  }
  return { label, tag: el.tagName.slice(0,64), properties }
}

/** Accept only already-authorized bytes of the exact bound Canvas revision. Asset IDs still require a separate asset access check. */
export function resolveCanvasSelection(hint: ScreenContextHint, sourceHtml: string, durationMs: number | null) {
  if (hint.resource.kind !== 'canvas' || hint.screen_key === 'assets') throw new Error('Mismatched Canvas context.')
  if (hint.view.playhead_ms !== undefined && (durationMs === null ? hint.view.playhead_ms !== 0 : hint.view.playhead_ms > durationMs)) {
    throw new Error('Time is outside the referenced composition.')
  }
  const all = hint.selection.some(r => r.kind !== 'asset') ? descendants(parse(sourceHtml, { sourceCodeLocationInfo: true })) : []
  const selection = hint.selection.map(ref => {
    if (ref.kind === 'asset') return ref
    const stage = one(all.filter(el => hasClass(el, 'cv-stage')))
    const id = ref.kind === 'layer' ? ref.id : ref.layer_id
    const layer = one(children(stage).filter(el => hasClass(el, 'cv-layer') && attr(el, 'data-layer-id') === id))
    if (ref.kind === 'layer') return { ...ref, ...summary(layer) }
    const element = one(descendants(layer).filter(el => 'source_range' in ref
      ? el.sourceCodeLocation?.startOffset === ref.source_range.start && el.sourceCodeLocation?.endOffset === ref.source_range.end
      : attr(el, 'data-element-id') === ref.id))
    return { ...ref, ...summary(element) }
  })
  return { ...hint, selection }
}