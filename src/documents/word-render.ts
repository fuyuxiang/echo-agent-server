import { prepareOfficeRender } from './core/render-preflight.js'
import { readWordBody } from './core/readers/docx.js'
import type { VisualOptions } from './core/readers/office.js'
import { slideIssues } from '../kb/parsers/slide-issues.js'
import { convertWithWorker } from '../kb/parsers/slide-socket.js'

export const wordIssues = {
  ...slideIssues,
  office_missing: '未找到可运行的 LibreOffice Writer',
  invalid_package: '无法验证 Word 文档结构',
  word_disabled: '未开启 Word 分页',
  word_visibility: '无法确认正文的可见范围',
  word_font: '文档字体不在已核验的字体范围内',
  word_layout: '当前排版无法安全保留',
  word_range: '指定页码不在本次渲染范围内',
  word_mismatch: '分页文字与可见正文不一致',
  word_limit: '超过 Word 分页核对的 100 页上限'
} as const
export type WordIssue = keyof typeof wordIssues

type Options = VisualOptions & { onWordFailure?: (code: WordIssue) => void }
type Report = { parts: { text: string; page?: number }[]; notices: string[] }
type Convert = (bytes: Buffer, signal: AbortSignal) => Promise<Buffer | WordIssue>

// Writer runs only in the deployment's isolated worker, with no host fallback.
const convert: Convert = (bytes, signal) => {
  const socket = process.env.ECHO_SLIDE_RENDER_SOCKET
  return socket ? convertWithWorker(socket, bytes, signal, 'docx') : Promise.resolve('worker_unavailable')
}

export async function renderWordPages(data: Buffer, options: Options, run: Convert = convert): Promise<Report> {
  const check = () => { options.signal.throwIfAborted(); options.check() }
  const wanted = options.targetPages
  const failed = async (code: WordIssue): Promise<Report> => {
    check()
    options.onWordFailure?.(code)
    const reason = wordIssues[code] + '，无法确认打印效果。'
    if (wanted || code === 'word_visibility' || code === 'invalid_package') return { parts: [], notices: [reason] }
    const body = await readWordBody(data, { check, selection:options.selection, maxImages:0 })
    check()
    return { parts:body.parts, notices:[...body.notices, reason] }
  }
  check()
  if (!options.wordPageRender) return failed('word_disabled')
  if (options.selection?.block) return failed('word_layout')
  if (wanted && (!wanted.length || wanted.some(page => !Number.isSafeInteger(page) || page < 1))) return failed('word_range')
  const clean = await prepareOfficeRender(data, 'docx')
  check()
  if ('error' in clean) return failed(clean.error)
  const pdf = await run(clean.bytes, options.signal).catch(() => 'conversion_failed' as const)
  check()
  if (typeof pdf === 'string') return failed(pdf)
  if (pdf.length > 32 * 1024 * 1024) return failed('pdf_limit')
  if (pdf.subarray(0,5).toString() !== '%PDF-') return failed('pdf_invalid')
  const { PDFParse } = await import('pdf-parse')
  check()
  const parser = new PDFParse({data:new Uint8Array(pdf), isEvalSupported:false, useWorkerFetch:false, maxImageSize:16_000_000})
  let release: Promise<void> | undefined
  const cancel = () => { release = parser.destroy().catch(() => {}) }
  options.signal.addEventListener('abort', cancel, {once:true})
  try {
    const info = await parser.getInfo({first:100, parsePageInfo:true}).catch(() => undefined)
    check()
    if (!info?.total) return failed('pdf_invalid')
    if (info.total > 100) return failed('word_limit')
    if (wanted?.some(page => page > info.total)) return failed('word_range')
    // Verify all extracted characters and physical page numbers before releasing
    // even one pixel. Out-of-scope text is only used locally in this comparison.
    const layer = await parser.getText().catch(() => undefined)
    check()
    const compact = (text: string) => text.replace(/\s/g, '')
    if (!layer || layer.pages.length !== info.total || layer.pages.some((p, i) =>
      p.num !== i+1 || info.pages[i]?.pageNumber !== p.num) ||
      compact(layer.pages.map(p => p.text).join('')) !== compact(clean.text)) return failed('word_mismatch')
    let boundary = 0, expected = 0, actual = 0
    const explicit = clean.text.split('\f')
    for (let i = 0; i < explicit.length - 1; i++) {
      expected += compact(explicit[i]).length
      do {
        if (boundary >= layer.pages.length - 1) return failed('word_mismatch')
        actual += compact(layer.pages[boundary++].text).length
      } while (actual < expected)
      if (actual !== expected) return failed('word_mismatch')
    }
    const parts: Report['parts'] = []
    const notices = ['按本次渲染分页，未读批注、修订和页眉页脚。字体和打印设置可能影响分页，严格核对请提供定稿 PDF。']
    let offset = 0, anchor = 0
    let images = options.documentMode === 'text' ? 0 : Math.min(12, options.maxImages ?? 12)
    for (const {num:page, text} of layer.pages) {
      check()
      const start = offset
      offset += compact(text).length
      if (wanted && !wanted.includes(page)) continue
      if (offset === start) {
        notices.push('本次渲染第 ' + page + ' 页无可核对正文。')
        options.pageRead?.record([{page,status:'blank'}])
        continue
      }
      while (clean.anchors[anchor].end <= start) anchor++
      const first = clean.anchors[anchor].label
      while (clean.anchors[anchor].end < offset) anchor++
      const last = clean.anchors[anchor].label
      const label = first === last ? first : first + ' 至 ' + last
      let caption = '', captured = false
      const size = info.pages[page - 1]
      let issue: WordIssue = images <= 0 ? 'image_budget' : 'raster_failed'
      if (images > 0 && size.width > 0 && size.height > 0) {
        const scale = 1600 / Math.max(size.width, size.height)
        const image = await parser.getScreenshot({partial:[page], scale, imageBuffer:true, imageDataUrl:false}).catch(() => undefined)
        check()
        const shot = image?.pages[0]
        if (shot?.pageNumber === page && image?.pages.length === 1 && shot.data?.length) {
          const png = Buffer.from(shot.data)
          if (png.length > 5 * 1024 * 1024) issue = 'image_limit'
          else if (png.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
            images--
            captured = await options.capture?.(png, 'image/png', page, 'pageImage') ?? false
            check()
            if (!captured) {
              const read = () => options.describe(png, 'image/png', page, 'pageImage').catch(() => '')
              caption = (await (options.pageRead ? options.pageRead(page,'word',read) : read())).trim()
              check()
              issue = 'vision_empty'
            }
          }
        }
      }
      if (!caption && !captured) {
        options.onWordFailure?.(issue)
        notices.push('第 ' + page + ' 页未核对版式（' + (options.documentMode === 'text' ? '仅文字' : wordIssues[issue]) + '）。')
      }
      parts.push({page, text:'本次渲染第 ' + page + ' 页，' + label + '\n' + text.trim() + (caption ? '\n整页识别 ' + caption : '')})
      options.pageRead?.record([{page,status:caption ? 'read' : 'partial'}])
    }
    return {parts, notices}
  } finally {
    options.signal.removeEventListener('abort', cancel)
    await (release ?? parser.destroy().catch(() => {}))
  }
}
