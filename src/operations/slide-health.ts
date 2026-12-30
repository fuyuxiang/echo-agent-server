import { renderSlides } from '../kb/parsers/slide-render.js'
import { slideProbeDeck } from '../kb/parsers/slide-probe-deck.js'
import { slideIssues, type SlideIssue } from '../kb/parsers/slide-issues.js'

interface SlideHealth {
  status: 'checking' | 'disabled' | 'ready' | 'unavailable'
  code: string
  message: string
  checkedAt: number | null
}

// The built-in slide has a dark rectangle at the center on a light background.
// A PDF with the right page count and a blank bitmap is not a successful probe.
export async function checkProbeImage(png: Buffer) {
  try {
    const { createCanvas, loadImage } = await import('@napi-rs/canvas')
    const image = await loadImage(png)
    if (image.width < 800 || image.height < 400) return false
    const ctx = createCanvas(80, 45).getContext('2d')
    ctx.drawImage(image, 0, 0, 80, 45)
    const center = ctx.getImageData(40, 22, 1, 1).data
    const corner = ctx.getImageData(3, 3, 1, 1).data
    return center[3] > 200 && corner[3] > 200 && [0, 1, 2].every(i => corner[i] - center[i] > 60)
  } catch { return false }
}

async function probe(): Promise<SlideIssue | undefined> {
  const signal = AbortSignal.timeout(35_000)
  let reason: SlideIssue = 'raster_failed'
  const pages = await renderSlides(await slideProbeDeck(), 1, [1], {
    signal, check: () => {},
    async describe(bytes) {
      return await checkProbeImage(bytes) ? 'ok' : ''
    },
    onSlideFailure(code) { reason = code === 'vision_empty' ? 'raster_failed' : code }
  })
  return pages.has(1) ? undefined : reason
}

// Liveness checks must neither wait for LibreOffice nor start one process per poll.
export function createSlideHealth(enabled: boolean, run = probe) {
  return createHealth(enabled, run, slideIssues, '正在验证 PPT 整页转图', '整页转换和图片内容检查通过',
    '未开启项目群附件分析或文档分析')
}

export function createHealth(enabled: boolean, run: () => Promise<string | undefined>, issues: Record<string, string>,
  pendingMessage: string, ready: string, disabled: string) {
  const checking: SlideHealth = { status: 'checking', code: 'checking', message: pendingMessage, checkedAt: null }
  let state: SlideHealth = enabled ? checking :
    { status: 'disabled', code: 'disabled', message: disabled, checkedAt: null }
  let pending: Promise<SlideHealth> | undefined
  function check(): Promise<SlideHealth> {
    if (!enabled) return Promise.resolve(state)
    if (pending) return pending
    state = checking
    pending = run().catch((err): SlideIssue => err?.name === 'TimeoutError' ? 'conversion_timeout' : 'conversion_failed')
      .then(code => {
        const checkedAt = Date.now()
        state = code
          ? { status: 'unavailable', code, message: issues[code], checkedAt }
          : { status: 'ready', code: 'ok', message: ready, checkedAt }
        return state
      }).finally(() => { pending = undefined })
    return pending
  }
  function current() {
    const ttl = state.code === 'worker_busy' ? 15_000 : 10 * 60_000
    if (enabled && (!state.checkedAt || Date.now() - state.checkedAt >= ttl)) void check()
    return state
  }
  return { current, check }
}
