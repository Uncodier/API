import { parseCanvasHtml } from '../html5-source';
import { attr, descendants, htmlNamespace } from '../source-index';
import { fail } from './contract';

export const renderGuidance = ' Use explicit color, font-size, font-family and font-weight. No font shorthand, CSS animations, comments or @ rules. Animate layers with data-enter="slide-up" and data-enter-ms="500", or data-keys.';

type Edit = {action:string;html?:string;changes?:{old_text:string;new_text:string}[]};

// Match the runtime@1 stylesheet veto, not strings in scripts, text or comments.
// Compare against the original so an unrelated edit to legacy HTML remains possible.
function unsupported(source:string) {
  const issues=new Map<string,number>();
  if(!/<style\b|\bstyle\s*=/i.test(source))return issues;
  let tree;
  try { tree=parseCanvasHtml(source).tree; } catch { fail('invalid_input'); }
  const record=(key:string)=>issues.set(key,(issues.get(key)??0)+1);
  for(const el of descendants(tree)) {
    const sheet=el.tagName==='style' && el.namespaceURI===htmlNamespace;
    const css=sheet?el.childNodes.map(n=>'value' in n?n.value:'').join(''):attr(el,'style');
    if(!css)continue;
    if(sheet && (css.length>32768 || /[\\@<>]|\/\*/.test(css)))record(css);
    for(const m of css.matchAll(/(?:^|[;{])\s*(font|animation(?:-[a-z-]+)?)\s*:[^;}]+/gi))record(m[0].slice(m[0].search(/[a-z]/i)));
  }
  return issues;
}

/** Only inspect authorized assistant edits. Never rewrite, execute or return CSS. */
export function checkCanvasEdit(edit:Edit, original='') {
  let source=edit.html;
  if(edit.action==='patch')source=applyChanges(original,edit.changes??[]);
  if(source===undefined || source===original)return;
  const next=unsupported(source);
  if(!next.size)return;
  const previous=unsupported(original);
  for(const [key,count] of next)if(count>(previous.get(key)??0))fail('unsupported_canvas_style');
}

export function applyChanges(source:string,changes:NonNullable<Edit['changes']>) {
  for(const {old_text,new_text} of changes) {
    const pos=source.indexOf(old_text);
    if(pos<0 || source.lastIndexOf(old_text)!==pos)fail('patch_conflict');
    source=source.slice(0,pos)+new_text+source.slice(pos+old_text.length);
    if(Buffer.byteLength(source)>262144)fail('payload_too_large');
  }
  return source;
}