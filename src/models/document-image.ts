import { createCanvas, loadImage } from '@napi-rs/canvas'

// Read dimensions before allocating a decoder. Only the scanned raster formats
// are accepted; no SVG, paths, URLs or arbitrary ffmpeg inputs.
function size(data: Buffer, mime: string) {
  if (data.length < 30 || data.length > 5 * 1024 * 1024) return
  if (mime === 'image/png' && data.toString('hex', 0, 8) === '89504e470d0a1a0a') {
    return [data.readUInt32BE(16), data.readUInt32BE(20)]
  }
  if (mime === 'image/gif' && data.toString('ascii',0,4) === 'GIF8') {
    return [data.readUInt16LE(6), data.readUInt16LE(8)]
  }
  if (mime === 'image/webp' && data.toString('ascii',0,4) === 'RIFF' && data.toString('ascii',8,12) === 'WEBP') {
    const chunk = data.toString('ascii',12,16)
    if (chunk === 'VP8X') return [data.readUIntLE(24,3) + 1, data.readUIntLE(27,3) + 1]
    if (chunk === 'VP8 ') return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff]
    if (chunk === 'VP8L') return [(data.readUInt16LE(21) & 0x3fff) + 1, ((data.readUInt32LE(21) >>> 14) & 0x3fff) + 1]
  }
  if (mime === 'image/jpeg' && data.readUInt16BE(0) === 0xffd8) {
    for (let p = 2; p + 9 <= data.length && data[p] === 0xff;) {
      const marker = data[p+1]
      if (marker === 0xff) { p++; continue }
      const length = data.readUInt16BE(p+2)
      if (length < 2 || p + 2 + length > data.length || marker === 0xda) return
      if ([0xc0,0xc1,0xc2].includes(marker)) return [data.readUInt16BE(p+7), data.readUInt16BE(p+5)]
      p += 2 + length
    }
  }
}

export async function documentImage(data: Buffer, mime: string) {
  const [width, height] = size(data, mime) ?? []
  if (!width || !height || Math.max(width,height) > 8192 || width * height > 16_000_000) return
  const image = await loadImage(data).catch(() => undefined)
  if (!image || image.width * image.height !== width * height) return
  const scale = Math.min(1, 1600 / Math.max(image.width,image.height))
  const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)))
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0,0,canvas.width,canvas.height)
  ctx.drawImage(image,0,0,canvas.width,canvas.height)
  // Re-encode just the visible frame, stripping original metadata and later frames.
  const png = canvas.toBuffer('image/png')
  if (png.length <= 1_400_000) return {bytes:png, mime:'image/png'}
  const jpeg = canvas.toBuffer('image/jpeg', 90)
  if (jpeg.length <= 1_400_000) return {bytes:jpeg, mime:'image/jpeg'}
}
