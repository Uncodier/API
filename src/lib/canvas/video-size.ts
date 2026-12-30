/** Intrinsic display pixels, never a grant to read or decode an asset. */
export type CanvasVideoSize = { width: number; height: number }

export function validVideoSize({ width, height }: CanvasVideoSize) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    Math.max(width, height) <= 16384 && width * height <= 16_777_216
}

export function videoPlacement(stage: CanvasVideoSize, native: CanvasVideoSize | null, drop: { x?: number; y?: number } = {}) {
  // Unknown geometry uses the stage as a contain viewport: the video element
  // can still preserve its actual aspect without inventing source dimensions.
  const size = native && validVideoSize(native) ? native : stage
  const scale = Math.min(1, stage.width / size.width, stage.height / size.height)
  // Managed layers support subpixels; rounding a narrow clip to whole pixels
  // could change its aspect dramatically on a small stage.
  const px = (value: number) => Number(value.toFixed(4))
  const width = px(size.width * scale), height = px(size.height * scale)
  return { width, height, x: drop.x ?? px((stage.width - width) / 2), y: drop.y ?? px((stage.height - height) / 2) }
}