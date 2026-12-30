import type { VisualOptions } from './office.js'
import { PDFParse } from 'pdf-parse'
import type { Parser, ParserUnit } from './types.js'
import { createOcrClient, type OcrClient } from '../services/ocr.js'
const MIN_TEXT_LEN = 50

export function createPdfParser(ocr: OcrClient): Parser {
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
    const { total, pages } = await parser.getInfo({ first: 12, parsePageInfo: true })
    options.signal.addEventListener('abort', cancel, { once: true })
    for (let page = 1; page <= Math.min(total, 100); page++) {
      options.check()
      const partial = [page]
      const layer = await parser.getText({ partial }).catch(() => undefined)
      options.check()
      const text = layer?.pages[0]?.text.trim() ?? ''
      if (!layer) missingText.push(page)
      let caption = ''
      const size = pages[page - 1]
      if (size && size.width > 0 && size.height > 0) {
        const scale = 1600 / Math.max(size.width, size.height)
        const preview = await parser.getScreenshot({ partial, scale, imageBuffer: true, imageDataUrl: false }).catch(() => undefined)
        const bytes = preview?.pages[0]?.data
        options.check()
        if (bytes?.length && bytes.length <= 5 * 1024 * 1024) {
          const read = () => options.describe(Buffer.from(bytes), 'image/png').catch(() => '')
          caption = await (options.pageRead ? options.pageRead(page, 'pdf', read) : read())
          options.check()
        }
        if (!caption) missed.push(page)
      } else if (page <= 12) missed.push(page)
      const content = [text, caption && '页面识别 ' + caption].filter(Boolean).join('\n')
      if (content) parts.push({ text: content, page })
      options.pageRead?.record([{ page, status: !content ? 'failed' : !caption || !layer ? 'partial' : 'read' }])
    }
    if (total > 100) notices.push('共 ' + total + ' 页，仅解析前 100 页。')
    if (missingText.length) notices.push('文字层未读页码为 ' + missingText.join('、') + '。')
    if (total > 12) notices.push('第 13 页起未核对图像。')
    if (missed.length) notices.push('未能识别图像的页码为 ' + missed.join('、') + '。')
    return { parts, notices }
  } finally {
    options.signal.removeEventListener('abort', cancel)
    await (release ?? parser.destroy())
  }
}
