import { Parser, Tokenizer, defaultTreeAdapter, type DefaultTreeAdapterMap, type DefaultTreeAdapterTypes as Tree, type Token } from 'parse5'

export const markerHint = (source: string) => /data-(?:font-)?asset-id/i.test(source)
export const assetMarker = 'data-asset-id', fontMarker = 'data-font-asset-id'
export const htmlNamespace = 'http://www.w3.org/1999/xhtml', svgNamespace = 'http://www.w3.org/2000/svg'
export const htmlVoids = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '))
// Only these HTML elements can omit an end tag (never allow omission on a
// stage, binding layer, or canonical player, which have stricter range rules).
const optionalEnd = new Set('html head body li dt dd p rt rp optgroup option colgroup thead tbody tfoot tr td th'.split(' '))
export const projectionBlocked = new Set('head style script template noscript link base meta iframe frame frameset object embed form input button textarea select option portal fencedframe noembed noframes title plaintext xmp'.split(' '))
export const isAssetId = (s: string) => s.length === 36 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)

// Bound parse5's per-attribute duplicate scan *before* it accumulates a wide
// tag. The tokenizer and tree builder must run together (raw text, foreign
// content, and insertion modes). Both hosts pin this parse5 interface to 7.3.0.
class CanvasTokenizer extends Tokenizer {
  markerNameSeen = false
  protected override _leaveAttrName() {
    // Also see genuine names on duplicate, end or unfinished tags that the
    // tree builder need not emit. Never classify raw strings as attributes.
    if (this.currentAttr.name === assetMarker || this.currentAttr.name === fontMarker) this.markerNameSeen = true
    super._leaveAttrName()
  }
  protected override _createAttr(first: string) {
    if (this.currentToken && 'attrs' in this.currentToken && this.currentToken.attrs.length >= 256) throw new RangeError()
    super._createAttr(first)
  }
}
class CanvasParser extends Parser<DefaultTreeAdapterMap> {
  starts = new Map<number,string>()
  ends = new Map<number,string>()
  markers = new Set<number>()
  startCount = 0
  audit = false
  override onStartTag(token: Token.TagToken) {
    if (++this.startCount > 12000 || this.openElements.stackTop >= 128 || this.activeFormattingElements.entries.length > 256) throw new RangeError()
    if (this.audit) {
      this.starts.set(token.location!.startOffset, token.tagName)
      for (const a of token.attrs) if (a.name === assetMarker || a.name === fontMarker) {
        this.markers.add(token.location!.attrs![a.name].startOffset)
      }
    }
    super.onStartTag(token)
  }
  override onEndTag(token: Token.TagToken) {
    if (this.audit) this.ends.set(token.location!.startOffset, token.tagName)
    super.onEndTag(token)
  }
}

/** Verify token provenance before using the recovered tree as evidence. A DOM
 * walk alone cannot see dropped start tags, repeated body tags, or tokens in
 * select insertion mode. A tokenizer alone cannot identify their real owners. */
function accounted(parser: CanvasParser, source: string) {
  const stack: Tree.ParentNode[] = [parser.document]
  let count = 0
  while (stack.length) {
    const parent = stack.pop()!
    let end = 'tagName' in parent ? parent.sourceCodeLocation?.startTag?.endOffset ?? 0 : 0
    const limit = 'tagName' in parent ? parent.sourceCodeLocation?.endTag?.startOffset ?? parent.sourceCodeLocation?.endOffset ?? Infinity : Infinity
    for (const child of parent.childNodes) {
      if (++count > 12000) return false
      if (!('tagName' in child)) continue
      const loc = child.sourceCodeLocation
      // Implied html/head/body/tbody/colgroup carry no source token. A copy
      // made by formatting reconstruction, or an overlapping sibling, is not
      // interchangeable with the indexed source element.
      if (loc?.startTag) {
        const name = child.namespaceURI === htmlNamespace ? child.tagName : child.tagName.toLowerCase()
        if (parser.starts.get(loc.startTag.startOffset) !== name || loc.startOffset < end || loc.endOffset > limit) return false
        parser.starts.delete(loc.startTag.startOffset)
        end = loc.endOffset
        if (loc.endTag) {
          if (parser.ends.get(loc.endTag.startOffset) !== name) return false
          parser.ends.delete(loc.endTag.startOffset)
        } else if (child.namespaceURI === htmlNamespace ? !optionalEnd.has(name) && !htmlVoids.has(name) :
          source.slice(loc.startTag.endOffset - 2, loc.startTag.endOffset) !== '/>') return false
      } else if (!['html','head','body','tbody','colgroup'].includes(child.tagName)) return false
      stack.push('content' in child ? (child as Tree.Template).content : child)
    }
  }
  return !parser.starts.size && !parser.ends.size
}

export function parseCanvasHtml(source: string) {
  let ambiguous = false, created = 0, repairs = 0
  // These operations occur during recovery, not ordinary tree construction.
  // Bound foster-parent insertions and adoption-agency moves before splicing
  // sibling arrays; not every repair has a parse5 error code.
  function repair() { ambiguous = true; if (++repairs > 128) throw new RangeError() }
  const duplicateOffsets: number[] = []
  const parser = new CanvasParser({ sourceCodeLocationInfo: true, scriptingEnabled: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(...args) {
        if (++created > 12003) throw new RangeError()
        return defaultTreeAdapter.createElement(...args)
      },
      detachNode(...args) { repair(); defaultTreeAdapter.detachNode(...args) },
      insertBefore(...args) { repair(); defaultTreeAdapter.insertBefore(...args) },
      insertTextBefore(...args) { repair(); defaultTreeAdapter.insertTextBefore(...args) },
      adoptAttributes(...args) { repair(); defaultTreeAdapter.adoptAttributes(...args) },
    },
    onParseError(err) {
      // A fragment is a supported Canvas source. Missing doctype changes no
      // ownership by itself; all other reported repairs fail binding closed.
      if (err.code !== 'missing-doctype') ambiguous = true
      if (err.code === 'duplicate-attribute') duplicateOffsets.push(err.startOffset)
    },
  })
  parser.audit = markerHint(source)
  const tokenizer = new CanvasTokenizer(parser.options, parser)
  parser.tokenizer = tokenizer
  tokenizer.write(source, true)
  // Arbitrary source with only inert marker text is still source-only, even
  // if unrelated markup has parse errors. If a real name occurred, do not
  // accept an empty manifest merely because recovery discarded its token.
  ambiguous = tokenizer.markerNameSeen && (ambiguous || !accounted(parser, source))
  return { tree: parser.document, duplicateOffsets, markers: parser.markers, ambiguous }
}
