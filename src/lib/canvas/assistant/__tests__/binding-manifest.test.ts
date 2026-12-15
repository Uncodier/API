/** @jest-environment node */
// This contract runs unchanged against each host's local parser and pinned parse5.
import { CanvasBindingError, deriveCanvasBindings } from '@/lib/canvas/binding-manifest'

const font = 'abcdefab-0000-4000-8000-000000000001', asset = 'abcdefab-0000-4000-8000-000000000002'
const ref = `data-asset-id="${asset}"`, fontRef = `data-font-asset-id="${font}"`
const stage = (layers: string) => `<main class="cv-stage" data-cv-runtime="1" data-width="320" data-height="180" data-duration-ms="9000">${layers}</main>`
const clip = (attrs = ref, content = '') => `<div class="cv-layer cv-video" data-layer-id="clip" ${attrs}>${content}</div>`
const video = {id:asset, kind:'video', layer:'clip', a:0, b:9000, o:0}
const unsupported = (html: string) => {
  let error: unknown
  try { deriveCanvasBindings(html) } catch (e) { error = e }
  expect(error).toBeInstanceOf(CanvasBindingError)
  expect((error as Error).message).toBe('invalid_binding')
}

it('derives only real, renderer-owned attributes in composed HTML5 source', () => {
  const script = `<script>const fake = '${clip()}';</script>`
  const css = `<style>.note::after { content: '<img ${ref}>'; color: red }</style>`
  const fake = `<!-- 🐝 ${clip()} -->${script}${css}<textarea>${clip()}</textarea><div title='${clip()}'>data-font-asset-id</div>`
  expect(deriveCanvasBindings(fake)).toEqual([])
  expect(deriveCanvasBindings(fake+'<section id="first" id="ignored">')).toEqual([])
  unsupported('<img data-asset-id') // genuine attribute, no emitted start tag
  unsupported('<div></div data-asset-id>')
  const source = '<!DOCTYPE html>\r\n' + fake + stage(
    `<h1 data-layer-id="heading" class="cv-layer cv-text" DATA-FONT-ASSET-ID='${font.toUpperCase()}'><b>🦋 A &amp; B</b></h1>` +
    `<div class="cv-layer cv-svg" data-layer-id="vector"><svg viewBox="0 0 10 10"><circle r="3"/></svg></div>` +
    `<article class="cv-layer cv-html" data-layer-id="custom"><strong>Exact HTML</strong></article>` +
    clip('data-in=400 data-out=2800 data-media-offset-ms=900',`<video ${ref}></video>`))
  expect(deriveCanvasBindings(source)).toEqual([
    {id:font,kind:'font',layer:'heading',a:0,b:9000,o:0}, {...video,a:400,b:2800,o:900},
  ])
})

it.each(['image','audio','video','svg','file'] as const)('pins one %s per owning layer', kind => {
  const childTag = kind === 'image' || kind === 'svg' ? 'img' : kind
  const nested = childTag === 'img' ? `<img ${ref}>` : `<${childTag} ${ref}></${childTag}>`
  const expected = [{...video,kind}]
  const source = (attrs:string, child:string) => stage(clip(attrs,child).replace('cv-video',`cv-${kind}`))
  expect(deriveCanvasBindings(source(ref,''))).toEqual(expected)
  if (kind !== 'file') {
    expect(deriveCanvasBindings(source('',nested))).toEqual(expected)
    expect(deriveCanvasBindings(source(ref,nested))).toEqual(expected)
  }
})

it('does not confuse an inspector layout lock with an ambiguous marker', () => {
  expect(deriveCanvasBindings('<style>.artwork{width:100%;position:relative}</style>' +
    stage(clip(`${ref} style="position:absolute;width:80%"`)))).toEqual([video])
  unsupported(stage(clip(`${ref} data-locked=true style="--w:2px;--w:8px"`)))
  unsupported(stage(clip(`${ref} data-locked=true`).replace('cv-video','unmanaged')))
})

it('keeps user locks/visibility independent of private bindings, offsets and evidence kind', () => {
  expect(deriveCanvasBindings(stage(clip(`${ref} data-locked=true data-hidden=true`)))).toEqual([video])
  expect(deriveCanvasBindings(stage(clip(`data-asset-id="${asset.replace('a','&#97;')}"`)))).toEqual([video])
  expect(deriveCanvasBindings(stage(clip()+clip().replace('"clip"','"second"')))).toEqual([video,{...video,layer:'second'}])
  const svg = `<svg class="cv-layer cv-svg" data-layer-id="svg" ${ref}/>`
  expect(deriveCanvasBindings(stage(svg))).toEqual([{...video,kind:'svg',layer:'svg'}])
})

it.each<[string,string]>([
  ['duplicate attribute',stage(clip(`${ref} DATA-ASSET-ID=x`))],
  ['missing attribute separator',stage(clip(`${ref}data-extra="q"`))],
  ['unterminated marker',stage(clip())+`<img ${ref}`],
  ['end tag with attribute',stage(clip()).replace('</div>',`</div ${ref}>`)],
  ['duplicate body token',`<body>${stage(clip())}<body ${fontRef}>`],
  ['discarded token',stage(clip()+`<select><img ${ref}></select>`)],
  ['dropped unmarked wrapper',stage(`<select><div></div></select>`+clip())],
  ['template content',stage(clip()+`<template><template><img ${ref}></template></template>`)],
  ['foster parenting',stage(`<table>${clip()}</table>`)],
  ['formatting reconstruction',stage(`<b><i>text</b>rest</i>`+clip())],
  ['unmanaged outside stage',stage(clip())+`<img ${ref}>`],
  ['missing nonoptional end tag',stage(clip('',`<video ${ref}>`))],
  ['implied end in marked subtree',stage(clip(ref,'<span>fallback'))],
  ['unclosed SVG child',stage(clip()+'<svg><path></svg>')],
  ['HTML image alias repaired into img',stage(clip('',`<image ${ref}>`).replace('cv-video','cv-image'))],
  ['unmanaged layer',stage(`<aside>${clip()}</aside>`)],
  ['unmanaged stage',stage(clip()).replace('runtime="1"','runtime="2"')],
  ['multiple stages',stage(clip())+stage('')],
  ['missing dimensions',stage(clip()).replace('data-width','width')],
  ['duplicate layer id',stage(clip()+clip(''))],
  ['ambiguous kind',stage(clip()).replace('cv-video','cv-video cv-file')],
  ['invalid UUID',stage(clip(ref.replace(asset,asset+' ')))],
  ['invalid layer id',stage(clip()).replace('"clip"','"clip/1"')],
  ['conflicting child',stage(clip(ref,`<video ${ref.replace(asset,font)}></video>`))],
  ['competing children',stage(clip('',`<video ${ref}></video><video ${ref}></video>`))],
  ['wrong child kind',stage(clip('',`<img ${ref}>`))],
  ['nested managed identity',stage(clip('',`<video data-layer-id="inner" ${ref}></video>`))],
  ['inside custom markup',stage(clip('',`<aside><video ${ref}></video></aside>`))],
  ['font on video',stage(clip(fontRef))],
  ['foreign marker',stage(`<svg><g ${ref}/></svg>`)],
  ['blocked form owner',`<form>${stage(clip())}</form>`],
  ['blocked layer tag',stage(clip().replace(/div/g,'button'))],
  ['invalid timing',stage(clip(`${ref} data-in=9 data-out=9`))],
  ['source-only geometry',stage(clip(`${ref} style="--w:auto"`))],
  ['invalid clip keys',stage(clip(`${ref} data-keys="xxx"`))],
  ['512-layer cap',stage(Array.from({length:513},(_,i)=>clip().replace('"clip"',`"c${i}"`)).join(''))],
  ['UTF-8 byte cap',stage(clip()+'🦋'.repeat(65536))],
  ['depth cap',stage(clip()+'<span>'.repeat(160)+'</span>'.repeat(160))],
  ['token cap',stage(clip()+'<br>'.repeat(12001))],
  ['attribute cap',stage(clip(ref+' '+Array.from({length:300},(_,i)=>`a${i}`).join(' ')))],
])('rejects %s without a partial verdict or authored diagnostics', (_label, html) => unsupported(html))
