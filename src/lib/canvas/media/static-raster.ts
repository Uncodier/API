// Mirrored from market-fit/lib/canvas/media/static-raster.ts. Server-only:
// decode only a bounded first-party raster before preparing a private copy.
import sharp from 'sharp'
import { identifyCanvasUpload, maxCanvasImageBytes } from '../source-formats'

const maxPixels = 16_777_216, maxEdge = 16_384

// Some decoders return only the first frame or silently ignore APNG chunks.
// Inspect chunk boundaries, not substrings inside metadata or compressed pixels.
function staticContainer(bytes: Buffer, mime: string) {
  if (mime === 'image/jpeg') return bytes.length >= 4 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9
  if (mime === 'image/png') {
    for (let pos = 8; pos + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(pos), type = bytes.toString('latin1', pos + 4, pos + 8)
      pos += 12 + size
      if (pos > bytes.length || type === 'acTL' || type === 'fcTL' || type === 'fdAT') return false
      if (type === 'IEND') return size === 0 && pos === bytes.length
    }
  } else if (mime === 'image/webp') {
    if (bytes.length < 20 || bytes.readUInt32LE(4) !== bytes.length - 8) return false
    let pos = 12
    while (pos + 8 <= bytes.length) {
      const type = bytes.toString('latin1', pos, pos + 4), size = bytes.readUInt32LE(pos + 4)
      if (type === 'ANIM' || type === 'ANMF' || (type === 'VP8X' && (size !== 10 || (bytes[pos + 8] & 2) !== 0))) return false
      pos += 8 + size + (size % 2)
    }
    return pos === bytes.length
  }
  return false
}

/** Accept only a complete, static supported raster. Report the oriented display size,
 * not raw JPEG sensor axes. The original bytes, not a transcoded derivative, are hashed. */
export async function staticRasterSize(bytes: Uint8Array, mime: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (!bytes.length || bytes.length > maxCanvasImageBytes || identifyCanvasUpload(bytes, '').mime !== mime ||
      !staticContainer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), mime)) return null
  try {
    const image = sharp(bytes, { limitInputPixels: maxPixels, failOn: 'warning', pages: 1, ignoreIcc: true }).timeout({ seconds: 3 })
    const meta = await image.metadata()
    if (meta.format !== mime.slice('image/'.length) || (meta.pages ?? 1) !== 1 ||
        meta.width < 1 || meta.height < 1 || Math.max(meta.width, meta.height) > maxEdge || meta.width * meta.height > maxPixels) return null
    signal.throwIfAborted()
    // Header inspection or a scaled preview alone is not a full decode. Force
    // every row through the decoder; keep output to one byte/pixel (≤16 MiB).
    const pixels = await image.removeAlpha().greyscale().raw({ depth: 'uchar' }).toBuffer()
    signal.throwIfAborted()
    if (pixels.length !== meta.width * meta.height) return null
    return meta.autoOrient
  } catch {
    signal.throwIfAborted()
    return null
  }
}