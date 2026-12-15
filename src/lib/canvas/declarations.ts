// Index inline declaration values without normalizing untouched declarations. Escaped,
// comment-bearing or otherwise ambiguous declarations remain source-editable only.
export function declarations(input: string) {
  const spans = new Map<string, { start: number; end: number }>()
  const style: Record<string, string> = Object.create(null)
  let editable = true, begin = 0, quote = '', depth = 0, comment = false
  for (let i = 0; i <= input.length; i++) {
    const c = input[i]
    if (comment) { if (input.startsWith('*/', i)) { comment = false; i++ }; continue }
    if (c === '\\') { i++; continue }
    if (quote) { if (quote === c) quote = ''; continue }
    if (c === '"' || c === "'") { quote = c; continue }
    if (input.startsWith('/*', i)) { comment = true; i++; continue }
    if (c === '(' || c === '[') depth++
    if (c === ')' || c === ']') { if (!depth) editable = false; depth-- }
    if (c === '{' || c === '}') editable = false
    if ((!c || c === ';') && !depth) {
      const raw = input.slice(begin, i)
      if (raw.trim()) {
        const m = /^(\s*)([\w-]+)(\s*:\s*)/.exec(raw)
        if (!m) editable = false
        else {
          const prop = m[2].startsWith('--') ? m[2] : m[2].toLowerCase()
          const start = begin + m[1].length + m[2].length + m[3].length
          if (spans.has(prop)) editable = false
          const value = raw.slice(m[0].length).trimEnd()
          spans.set(prop, { start, end: start + value.length }); style[prop] = value
        }
      }
      begin = i + 1
    }
  }
  return { spans, style, editable: editable && !quote && !depth && !comment }
}