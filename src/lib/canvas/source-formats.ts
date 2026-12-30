import type { CanvasVideoSize } from './video-size'

export type CanvasAssetKind = 'image' | 'svg' | 'audio' | 'video' | 'font' | 'file'
export interface CanvasBinAsset {
  id: string; name: string; mime: string; kind: CanvasAssetKind
  workspaceVideoDigest?: string; videoSize?: CanvasVideoSize | null
  workspaceImageDigest?: string; imageSize?: { width: number; height: number }
}

export const maxCanvasVideoBytes = 16 * 1048576
export const maxCanvasImageBytes = 8 * 1048576
export const workspaceImageMimes = ['image/png', 'image/jpeg', 'image/webp'] as const
export const isWorkspaceImageMime = (mime: string): mime is typeof workspaceImageMimes[number] => workspaceImageMimes.some(type => type === mime)
export const isWorkspaceMediaDigest = (s: unknown): s is string => typeof s === 'string' && s.length === 64 && /^[a-f0-9]+$/.test(s)
export const isWorkspaceVideoDigest = isWorkspaceMediaDigest

const supported: Record<string, CanvasAssetKind> = { 'image/svg+xml':'svg', 'image/jpeg':'image', 'image/png':'image', 'image/webp':'image', 'image/gif':'image',
  'audio/mpeg':'audio', 'audio/wav':'audio', 'audio/ogg':'audio', 'audio/mp4':'audio', 'audio/webm':'audio',
  'video/mp4':'video', 'video/webm':'video', 'font/woff':'font', 'font/woff2':'font' }
export function assetKind(mime: string): CanvasAssetKind {
  return Object.hasOwn(supported,mime) ? supported[mime] : ['audio','video','image'].includes(mime) ? mime as CanvasAssetKind : 'file'
}
export const uploadTypes = Object.keys(supported).join(',') + ',.woff,.woff2,.pdf,.txt,.html'

/** Inspect bytes at intake; the private renderer must independently validate them before decoding. */
export function identifyCanvasUpload(bytes: Uint8Array, hint: string): { mime: string; ext: string } {
  const at = (s: string, offset=0) => [...s].every((c,i)=>bytes[offset+i]===c.charCodeAt(0))
  const type = (mime: string, ext: string) => ({mime,ext})
  if (at('wOF2')) return type('font/woff2','woff2')
  if (at('wOFF')) return type('font/woff','woff')
  if (at('\x89PNG\r\n\x1a\n')) return type('image/png','png')
  if (at('\xff\xd8\xff')) return type('image/jpeg','jpg')
  if (at('RIFF') && at('WEBP',8)) return type('image/webp','webp')
  if (at('GIF89a') || at('GIF87a')) return type('image/gif','gif')
  if (at('RIFF') && at('WAVE',8)) return type('audio/wav','wav')
  if (at('ftyp',4)) return hint.startsWith('audio/') ? type('audio/mp4','m4a') : type('video/mp4','mp4')
  if (at('\x1a\x45\xdf\xa3')) return hint.startsWith('audio/') ? type('audio/webm','webm') : type('video/webm','webm')
  if (at('OggS')) return type('audio/ogg','ogg')
  if (at('ID3') || (bytes[0]===255 && (bytes[1]&0xe0)===0xe0)) return type('audio/mpeg','mp3')
  if (hint==='image/svg+xml' && bytes.length<=1024*1024 && /^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(new TextDecoder().decode(bytes.slice(0,1024)))) return type(hint,'svg')
  if (at('%PDF-')) return type('application/pdf','pdf')
  return type('application/octet-stream','bin')
}