import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { escapeAttr, escapeText, type CanvasDocument, type CanvasLayer } from './model-types'
import { attr, children, descendants, htmlNamespace, sourceIndex } from './source-index'
import { inertStyle, inertStylesheet, safeColor, scopedName } from './render-style'

import { projectionBlocked as blocked, svgNamespace as svgNs } from './html5-source'
import { indexedCanvasBindings } from './binding-manifest'
import { canvasPresetShape } from './preset-shape'
import { framePlaceholder } from './frame-placeholder'
import { canvasAssetLabel } from './asset-label'

const htmlTags = new Set('div span p strong b i em h1 h2 h3 h4 h5 h6 small s u sub sup mark br blockquote ul ol li pre code section article header footer main figure figcaption'.split(' '))
const shapes = new Set('svg g path rect circle ellipse line polyline polygon text tspan'.split(' '))
function svgAttr(name: string, value: string) {
  if (name === 'fill' || name === 'stroke') return safeColor(value)
  if (name === 'd') return value.length <= 16384 && /^[MmZzLlHhVvCcSsQqTtAa\d\s,.+\-Ee]+$/.test(value)
  if (name === 'viewBox' || name === 'points') return value.length <= 2048 && /^[\s\d,.+\-eE]+$/.test(value)
  if (name === 'transform') return value.length <= 160 && /^(?:(?:matrix|translate|scale|rotate|skew[XY])\([\s\d,.-]+\)\s*)+$/.test(value)
  return ['width','height','x','y','cx','cy','r','rx','ry','x1','x2','y1','y2','stroke-width','opacity','font-size'].includes(name) && /^-?\d{1,5}(?:\.\d{1,5})?%?$/.test(value)
}

type State = { count: number; layers: Map<Tree.Element,{layer:CanvasLayer;index:number}>; nested: Map<number,number>; textSlots?: Map<number,number>; pinnedSvg?: Set<string>; svgRoot?: Tree.Element }
function project(n: Tree.ChildNode, state: State, depth = 0): string {
  if (++state.count > 12000 || depth > 64) return ''
  if ('value' in n) return escapeText(n.value)
  if (!('tagName' in n)) return ''
  const info = state.layers.get(n), foreignSvg = n.namespaceURI === svgNs
  if (blocked.has(n.tagName) || foreignSvg && !shapes.has(n.tagName) || !foreignSvg && n.namespaceURI !== htmlNamespace) return ''
  // A pinned SVG uses our checked image player, never an HTML img nested
  // inside an SVG namespace. Project its managed outer box as ordinary HTML.
  const svg = foreignSvg && !(info && state.pinnedSvg?.has(info.layer.id))
  const tag = svg ? n.tagName : htmlTags.has(n.tagName) ? n.tagName : 'div'
  const vals: string[] = []; const set = (k:string,v:string) => vals.push(` ${k}="${escapeAttr(v)}"`)
  const classes = (attr(n,'class') ?? '').split(/\s+/).map(scopedName).filter(Boolean)
  if (classes.length) set('class',classes.join(' '))
  const id = scopedName(attr(n,'id') ?? ''); if (id) set('id',id)
  const style = n === state.svgRoot ? '' : inertStyle(attr(n,'style'),!!info)
  if (style) set('style',style)
  if (svg) for (const a of n.attrs) {
    if (!a.namespace && svgAttr(a.name,a.value) && !(n === state.svgRoot && ['width','height','viewBox'].includes(a.name))) set(a.name,a.value)
  }
  // A blob SVG is decoded as a raster image. Cap its intrinsic viewport even
  // when the source has huge dimensions (or percentages). Never alter Source.
  if (n === state.svgRoot) {
    const view=(attr(n,'viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
    const hasView=view.length===4 && view.every(v=>Number.isFinite(v) && Math.abs(v)<=1e6) && view[2]>0 && view[3]>0
    const dimension=(key:string,fallback:number)=>{const a=attr(n,key) ?? ''; return /^\d{1,5}(?:\.\d{1,5})?(?:px)?$/.test(a) && parseFloat(a)>0 ? parseFloat(a) : fallback}
    const w=dimension('width',hasView ? view[2] : 300),h=dimension('height',hasView ? view[3] : 150),scale=Math.min(1,4096/w,4096/h)
    set('width',String(Math.max(1,Math.round(w*scale))));set('height',String(Math.max(1,Math.round(h*scale))));set('viewBox',hasView ? view.join(' ') : `0 0 ${w} ${h}`)
  }
  const e = state.nested.get(n.sourceCodeLocation?.startOffset ?? -1); if (e !== undefined) set('data-cv-e',String(e))
  if (info) { set('data-cv-l',String(info.index)); if (info.layer.kind === 'audio') set('data-cv-audio','') }
  // Mark the original text owner, not a wrapper that would change inherited typography.
  if (state.textSlots && !svg) {
    const content = n.childNodes.filter(child => child.nodeName !== '#comment')
    const offset = content.length === 1 && 'value' in content[0] ? content[0].sourceCodeLocation?.startOffset
      : !n.childNodes.length && info ? n.sourceCodeLocation?.endTag?.startOffset : undefined
    const slot = offset === undefined ? undefined : state.textSlots.get(offset)
    if (slot !== undefined) set('data-cv-text',String(slot))
  }
  let content = n.childNodes.map(c => project(c,state,depth+1)).join('')
  if (info) {
    const { layer } = info
    const kind = layer.kind
    if (kind === 'image' || kind === 'audio' || kind === 'video' || kind === 'svg' && (layer.attrs['data-asset-id'] || state.pinnedSvg?.has(layer.id))) {
      // Never forward authored src, href, controls, autoplay, poster or style URLs.
      const fit = layer.attrs['data-fit'] === 'cover' ? 'cover' : 'contain'
      const position = layer.style['object-position'] || ''
      const av = kind === 'audio' || kind === 'video'
      content = framePlaceholder(kind) + `<${av ? `${kind} muted playsinline` : 'img alt=""'} data-cv-media style="width:100%;height:100%;object-fit:${fit};${escapeAttr(inertStyle('object-position:'+position))}"${av ? `></${kind}>` : '>'}`
    } else if (kind === 'file' && n.childNodes.every(c => 'value' in c || c.nodeName === '#comment')) {
      // File attachments have no player. Replace the default filename, not custom artwork or a caption.
      const caption = n.childNodes.map(c => 'value' in c ? c.value : '').join('').trim()
      if (!caption || caption === layer.name || canvasAssetLabel(caption, 'file') !== caption) content = framePlaceholder('file')
    }
    const effect = layer.attrs['data-effect']
    if (effect === 'blur' || effect === 'shadow') {
      const raw = layer.style[effect === 'blur' ? '--blur' : '--shadow-blur'] || '4px'
      if (/^\d{1,2}(?:\.\d{1,2})?px$/.test(raw)) set('data-cv-filter',effect === 'blur' ? `blur(${raw})` : `drop-shadow(0 2px ${raw} ${safeColor(layer.style['--shadow-color']) ? layer.style['--shadow-color'] : 'black'})`)
    }
  } else if (n.tagName === 'img' || n.tagName === 'video' || n.tagName === 'audio') {
    content = framePlaceholder(n.tagName === 'img' ? 'image' : n.tagName)
  }
  return tag === 'br' ? '<br>' : `<${tag}${vals.join('')}>${content}</${tag}>`
}

const stylesheets = new WeakMap<CanvasDocument, string>()
function projectedStyles(doc: CanvasDocument, tree: Tree.Document) {
  const cached = stylesheets.get(doc)
  if (cached !== undefined) return cached
  const css = descendants(tree).filter(n => n.tagName === 'style' && n.namespaceURI === htmlNamespace)
    .map(n => inertStylesheet(n.childNodes.map(c => 'value' in c ? c.value : '').join(''))).join('\n')
  stylesheets.set(doc, css)
  return css
}

// Project once in source order. A sheet can then omit inactive managed roots
// without parsing the document per cell or filtering HTML with a regex.
export function projectionParts(doc: CanvasDocument, design = false) {
  let index: ReturnType<typeof sourceIndex>
  try { index = sourceIndex(doc) } catch { return }
  const root = index.stage ?? index.body, state: State = { count:0,layers:new Map(),nested:new Map() }
  if (!root || !doc.managed && doc.diagnostics.some(s => s.startsWith('Too many'))) return
  try { state.pinnedSvg = new Set(indexedCanvasBindings(doc).filter(b => b.kind === 'svg').map(b => b.layer)) } catch { /* No private bindings in an invalid draft. */ }
  if (design) state.textSlots = new Map()
  doc.layers.forEach((l,i) => {
    const el = index.nodes.get(l); if (el) state.layers.set(el,{layer:l,index:i})
    if (!canvasPresetShape(doc,l)) l.elements.forEach((e,j) => state.nested.set(e.range.start,j))
    if (l.editable && !l.locked && l.textRange) state.textSlots?.set(l.textRange.start,i)
  })
  return { css:projectedStyles(doc,index.tree),parts:root.childNodes.map(n => ({
    index:'tagName' in n ? state.layers.get(n)?.index : undefined, html:project(n,state),
  })) }
}

export function projection(doc: CanvasDocument, design = false) {
  const result=projectionParts(doc,design)
  if(!result)return {html:'Preview unavailable.',css:''}
  return {css:result.css,html:result.parts.map(p=>p.html).join('')}
}

/** One layer, with the same allowlist as the stage, but no playback or media bindings. */
export function projectLayerThumbnail(doc: CanvasDocument, layer: CanvasLayer) {
  if (!['text','box','svg','html'].includes(layer.kind)) return null
  let index: ReturnType<typeof sourceIndex>
  try { index = sourceIndex(doc) } catch { return null }
  const node = index.nodes.get(layer)
  if (!node || layer.kind === 'svg' && [node,...children(node)].some(n => attr(n,'data-asset-id') !== undefined)) return null
  const html = project(node,{count:0,layers:new Map([[node,{layer,index:0}]]),nested:new Map()})
  return html ? { html, css:projectedStyles(doc,index.tree) } : null
}

/** Produce standalone static SVG XML with a fixed namespace, never blob the original. */
export function inertSvg(source: string) {
  if (source.length > 262144) throw new Error('SVG exceeds the visual-copy budget.')
  const fragment = parseFragment(source), svg = fragment.childNodes.find((n): n is Tree.Element => 'tagName' in n && n.tagName === 'svg' && n.namespaceURI === svgNs)
  if (!svg) throw new Error('Invalid SVG.')
  const copy = project(svg,{count:0,layers:new Map(),nested:new Map(),svgRoot:svg})
  return copy.replace(/^<svg\b/,'<svg xmlns="http://www.w3.org/2000/svg"')
}