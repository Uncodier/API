import { assetKind, type CanvasAssetKind } from './source-formats'

const typeLabels: Record<CanvasAssetKind, string> = {
  image: 'Image', svg: 'SVG', audio: 'Audio', video: 'Video', font: 'Font', file: 'File',
}

/** Browse-only formats get type artwork too. This is not a renderer allowlist. */
export function catalogAssetKind(fileType: string): CanvasAssetKind {
  const mime = fileType.split(';', 1)[0].trim().toLowerCase(), kind = assetKind(mime)
  if (kind !== 'file') return kind
  const major = mime.split('/')[0]
  return major === 'video' || major === 'image' || major === 'audio' || major === 'font' ? major : 'file'
}

// A stored name can be a locator instead of a title. Don't try to extract a filename:
// even a path segment or query string can contain a private identifier.
const urlPrefix = /\b[a-z][a-z\d+.-]*:\/\/|\b(?:https?:|blob:|data:|file:|mailto:|www\.)(?=\S)|^(?:\.{0,2}\/|\\)/i
const urlPathOrQuery = /^\S+(?:\/\S*|[?#]\S*=\S*)$/

export function canvasAssetLabel(name: string, kind: CanvasAssetKind): string {
  const label = name.trim()
  return !label || urlPrefix.test(label) || urlPathOrQuery.test(label) ? typeLabels[kind] : label
}