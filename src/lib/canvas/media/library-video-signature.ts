
const mp4Brands = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9',
  'mp41', 'mp42', 'avc1', 'M4V ', 'dash', 'MSNV'])
const otherBrands = new Set(['qt  ', 'M4A ', 'M4B ', 'avif', 'avis', 'mif1', 'msf1', 'miaf', 'heic', 'heix', 'hevc', 'hevx'])

function mp4(bytes: Buffer) {
  if (bytes.length < 24 || bytes.toString('latin1', 4, 8) !== 'ftyp') return false
  const size = bytes.readUInt32BE(0)
  // A complete file-type box, a recognized MP4 major brand and room for another box.
  // QuickTime, AVIF and HEIF can all use 'ftyp'; none is a Canvas video import.
  if (size < 16 || size > 4096 || size % 4 || size + 8 > bytes.length || !mp4Brands.has(bytes.toString('latin1', 8, 12))) return false
  for (let i = 16; i < size; i += 4) if (otherBrands.has(bytes.toString('latin1', i, i + 4))) return false
  return true
}

// For a nonzero byte, the position of the first set bit is the encoded width.
function vintWidth(first: number) { return Math.clz32(first) - 23 }

// Only parse lengths inside the finite EBML header (not the video segment).
function headerSize(bytes: Buffer, start: number, end: number) {
  if (start >= end || !bytes[start]) return null
  const width = vintWidth(bytes[start]), next = start + width
  if (next > end) return null
  let size = bytes[start] & (0xff >> width)
  for (let i = start + 1; i < next; i++) size = size * 256 + bytes[i]
  if (size > 4096 || size === 2 ** (7 * width) - 1 || next + size > end) return null
  return { size, next, end: next + size }
}

function webm(bytes: Buffer) {
  if (bytes.length < 12 || bytes.readUInt32BE(0) !== 0x1a45dfa3) return false
  const header = headerSize(bytes, 4, bytes.length)
  if (!header || header.end + 6 > bytes.length || bytes.readUInt32BE(header.end) !== 0x18538067) return false
  let found = false
  // Matroska and WebM share EBML magic. Require the actual DocType element, not a substring.
  for (let i = header.next; i < header.end;) {
    const width = vintWidth(bytes[i])
    if (width > 4 || i + width >= header.end) return false
    const element = headerSize(bytes, i + width, header.end)
    if (!element) return false
    if (width === 2 && bytes.readUInt16BE(i) === 0x4282) {
      if (found || element.size !== 4 || bytes.toString('latin1', element.next, element.end) !== 'webm') return false
      found = true
    }
    i = element.end
  }
  return found
}

/** Workspace edit/playback signatures; not codec or track probing. */
export function matchesLibraryVideo(bytes: Uint8Array, mime: 'video/mp4' | 'video/webm') {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return mime === 'video/mp4' ? mp4(view) : webm(view)
}