import { declarations } from './declarations'

// Positive CSS grammar only. Never forward arbitrary selectors, functions, escapes,
// at-rules, URLs, custom property references, font sources or animation timelines.
const color = /^(?:#[0-9a-f]{3,8}|[a-z]{1,24}|(?:rgba?|hsla?)\([\d.,%\s/-]+\))$/i
const length = /^-?(?:\d{1,5}(?:\.\d{1,4})?|\.\d{1,4})(?:px|em|rem|%)?$/i
const spatial = new Set(['font-size','line-height','letter-spacing','word-spacing','border-radius','border-width','outline-width','width','height','min-width','max-width','min-height','max-height','margin','padding','gap','left','top'])
const colors = new Set(['color','background','background-color','border-color','outline-color','fill','stroke'])
const enums: Record<string,string[]> = {
  'font-style':['normal','italic','oblique'],'font-weight':['normal','bold','lighter','bolder','100','200','300','400','500','600','700','800','900'],
  'text-align':['left','right','start','end','center','justify'],'text-decoration':['none','underline','line-through','overline'],
  'white-space':['normal','nowrap','pre','pre-wrap','pre-line'],'overflow':['hidden','visible','clip'],
  display:['block','inline','inline-block','flex','grid','none'],position:['absolute','relative','static'],
  'align-items':['start','end','center','stretch'],'justify-content':['start','end','center','space-between','space-around'],
  'border-style':['solid','dotted','dashed','none'],'object-fit':['cover','contain','fill','none'],
}
export function safeColor(value?: string) { return !!value && color.test(value) }
export function cssDeclaration(key: string, value: string) {
  if (value.length > 128) return false
  if (colors.has(key)) return safeColor(value)
  if (spatial.has(key)) return value.split(/\s+/).length <= 4 && value.split(/\s+/).every(v => length.test(v) && Math.abs(parseFloat(v)) <= 16384)
  if (key === 'opacity') return /^0(?:\.\d{1,5})?$|^1(?:\.0+)?$/.test(value)
  if (key === 'object-position') return /^(?:\d{1,3}%|center|top|bottom|left|right)(?: (?:\d{1,3}%|center|top|bottom|left|right))?$/.test(value)
  if (key === 'font-family') return /^[a-zA-Z][\w ,\-]{0,95}$/.test(value)
  return Object.hasOwn(enums,key) && enums[key].includes(value)
}
export function inertStyle(input = '', managed = false) {
  return Object.entries(declarations(input).style)
    .filter(([k,v]) => cssDeclaration(k,v) && !(managed && ['top','left','position','display','width','height','opacity'].includes(k)))
    .map(([k,v]) => `${k}:${v}`).join(';')
}
const simpleName = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
export const scopedName = (name: string) => simpleName.test(name) ? `cv-user-${name}` : ''

/** Only simple class/id/tag selectors and complete, flat rule lists. Unreviewed
 * CSS is still available verbatim in Source, not approximated into active CSS. */
export function inertStylesheet(input: string) {
  if (input.length > 32768 || /[\\@<>]|\/\*/.test(input)) return ''
  const out: string[] = []
  for (let start = 0; start < input.length; ) {
    const open = input.indexOf('{',start)
    if (open === -1) { if (input.slice(start).trim()) return ''; break }
    const close = input.indexOf('}',open+1)
    if (close === -1) return ''
    const selector = input.slice(start,open).trim(), body = input.slice(open+1,close)
    if (!/^[A-Za-z0-9#. _,-]+$/.test(selector) || body.includes('{')) return ''
    start = close + 1
    const selectors = selector.split(',').map(s => s.trim()).map(s => {
      if (s.startsWith('.') || s.startsWith('#')) { const cls = scopedName(s.slice(1)); return cls && s[0]+cls }
      return /^(?:div|span|p|h[1-6]|strong|em|b|i|svg|rect|circle|path|text)$/.test(s) ? s : ''
    })
    if (selectors.some(s => !s)) continue
    const rules = inertStyle(body); if (rules) out.push(`${selectors.map(s => `#cv-stage ${s}`).join(',')}{${rules}}`)
  }
  return out.join('\n')
}