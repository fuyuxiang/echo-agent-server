import type { VisualOptions } from './office.js'
import { PDFParse } from 'pdf-parse'
import type { Parser, ParserUnit } from './types.js'
import { createOcrClient, type OcrClient } from '../services/ocr.js'
const MIN_TEXT_LEN = 50

export function createPdfParser(ocr: OcrClient = createOcrClient(), onMissingText?: () => void): Parser {
  return {
    sourceType: 'pdf',
    async parse(buf) {
      const parser = new PDFParse({ data: new Uint8Array(buf) })
      try {
        const res = await parser.getText()
        const units: ParserUnit[] = []
        for (const page of res.pages) {
          const pageText = page.text.trim()
          let text = pageText
          if (text.length < MIN_TEXT_LEN && ocr.configured) {
            try {
              const screenshot = await parser.getScreenshot({
                partial: [page.num],
                desiredWidth: 1800
              })
              const png = screenshot.pages[0]?.data
              const recognized = png ? await ocr.extractFromImage(Buffer.from(png)) : ''
              if (recognized.trim()) text = recognized.trim()
            } catch {
              // OCR 暂时失败时仍保留 PDF 原有的文字层。
            }
          }
          if (!text) onMissingText?.()
          if (text) units.push({ text, location: { kind: 'page_section', page: page.num } })
        }
        return units
      } finally {
        await parser.destroy()
      }
    }
  }
}

/** 兼容直接使用 Parser 的测试；生产摄取通过 parseDocument 注入 Client。 */
export const pdfParser: Parser = createPdfParser(createOcrClient())

/** 短任务中保留文字层和视觉结果的区别；扫描页、混合页均按实际页码核对。 */
export async function readPdfPages(data: Buffer, options: VisualOptions) {
  const parser = new PDFParse({ data: new Uint8Array(data), isEvalSupported: false, useWorkerFetch: false, maxImageSize: 16_000_000 })
  const parts: { text: string; page: number }[] = []
  const notices: string[] = []
  const missed: number[] = []
  const missingText: number[] = []
  let release: Promise<void> | undefined
  const cancel = () => { release = parser.destroy().catch(() => {}) }
  try {
    options.signal.addEventListener('abort', cancel, { once: true })
    const requested = options.targetPages
    const { total, pages } = await parser.getInfo({ ...(requested ? { partial: requested.slice(0, 12) } : { first: 12 }), parsePageInfo: true })
    options.check()
    const selected = requested?.filter(page => page <= total) ?? Array.from({length:Math.min(total,100)}, (_,i) => i+1)
    if (requested) notices.push('PDF 共 ' + total + ' 页，本轮只分析所选范围内的 ' + selected.length + ' 页。')
    if (requested?.some(p => p > total)) notices.push('指定的部分页码超出文档范围。')
    for (const [index, page] of selected.entries()) {
      options.check()
      const partial = [page]
      const layer = await parser.getText({ partial }).catch(() => undefined)
      options.check()
      const text = layer?.pages[0]?.text.trim() ?? ''
      if (!layer) missingText.push(page)
      let caption = ''
      const size = pages.find(p => p.pageNumber === page)
      let captured = false
      if (index >= (options.maxImages ?? 12) && options.documentMode) {
        // No screenshot or provider call in text-only mode.
      } else if (size && size.width > 0 && size.height > 0) {
        const scale = 1600 / Math.max(size.width, size.height)
        const preview = await parser.getScreenshot({ partial, scale, imageBuffer: true, imageDataUrl: false }).catch(() => undefined)
        const bytes = preview?.pages[0]?.data
        options.check()
        if (bytes?.length && bytes.length <= 5 * 1024 * 1024) {
          const png = Buffer.from(bytes)
          captured = await options.capture?.(png, 'image/png', page, 'pageImage') ?? false
          if (!captured) {
            const read = () => (options.documentMode ? options.describe(png, 'image/png', page, 'pageImage')
              : options.describe(png, 'image/png')).catch(() => '')
            caption = await (options.pageRead ? options.pageRead(page, 'pdf', read) : read())
          }
          options.check()
        }
        if (!caption && !captured) missed.push(page)
      } else if (index < 12) missed.push(page)
      const content = [text, caption && '页面识别 ' + caption].filter(Boolean).join('\n')
      if (content) parts.push({ text: content, page })
      if (!captured) options.pageRead?.record([{ page, status: !content ? 'failed' : !caption || !layer ? 'partial' : 'read' }])
    }
    if (!requested && total > 100) notices.push('共 ' + total + ' 页，仅解析前 100 页。')
    if (missingText.length) notices.push('文字层未读页码为 ' + missingText.join('、') + '。')
    if (options.maxImages === 0) notices.push('本轮未请求图像识别，仅处理文字层。')
    else if (options.maxImages != null && options.maxImages < 12 && selected.length > options.maxImages) notices.push('受图像预算限制，第 ' + selected[options.maxImages] + ' 页起未核对图像。')
    else if (selected.length > 12) notices.push('本轮所选范围自第 ' + selected[12] + ' 页起未核对图像，可继续询问“第 ' +
      selected[12] + ' 到 ' + Math.min(total,selected[12]+11) + ' 页”。')
    if (missed.length) notices.push('未能识别图像的页码为 ' + missed.join('、') + '。')
    return { parts, notices }
  } finally {
    options.signal.removeEventListener('abort', cancel)
    await (release ?? parser.destroy())
  }
}
