import { coverage, planReading, selection, visualPages, type ReadingPlan } from '../documents/core/index.js'
import { boundDocument, pageList, requestedPages, type Reading } from './conversation-long-document.js'
import { extname } from 'node:path'
import { readWordBody } from '../kb/parsers/docx.js'
import { renderSlides } from '../kb/parsers/slide-render.js'
import { slideIssues, type SlideIssue } from '../kb/parsers/slide-issues.js'
import { readPresentation } from '../kb/parsers/pptx.js'
import { readCsv, readLines } from '../kb/parsers/text.js'
import { readWorkbook } from '../kb/parsers/xlsx.js'
import type { VisualOptions } from '../kb/parsers/office.js'

type Options = VisualOptions & Reading & {
  describeSlide?: VisualOptions['describe']
  comparison?: import('../documents/core/readers/table-sums.js').Comparison
  plan?: ReadingPlan
  pageImages?: boolean
  shadow?: (summary: { prior: number; proposed: number; changed: boolean }) => void
}
type Report = { parts: { text: string; page?: number }[]; notices: string[] }

function unread(reason: string): Report {
  return { parts: [], notices: [reason] }
}

async function slides(data: Buffer, options: Options): Promise<Report> {
  const structure = await readPresentation(data, { check: options.check, selection:options.selection })
  const wanted = options.targetPages
  const visible = structure.pages.filter(p => !wanted || wanted.includes(p.page))
  options.pageRead?.record(visible)
  if (wanted && !visible.length) return unread('指定的第 ' + pageList(wanted) + ' 页不在可读范围内，当前可见 ' + structure.pages.length + ' 页。')
  const layout = options.full || /排版|布局|版式|整页|按页|逐页/.test(options.question ?? '')
  const prior = visible.filter(p => p.visual || ((layout || wanted) && p.status !== 'blank')).map(p => p.page)
  const proposed = visualPages(options.plan ?? planReading({question: options.question ?? '', pages:wanted}), visible, options.full)
  if (!options.plan) options.shadow?.({ prior:prior.length, proposed:proposed.length, changed:prior.join() !== proposed.join() })
  const selected = options.plan ? proposed : prior
  const failures = new Map<SlideIssue, number[]>()
  const attempted = selected.slice(0, Math.min(12, options.maxImages ?? 12))
  const rendered = structure.skipped || options.pageImages === false || !attempted.length ? new Map<number, string>()
    : await renderSlides(data, structure.pages.length, attempted, {
      ...options, describe: options.describeSlide ?? options.describe,
      onSlideFailure(code, page) {
        failures.set(code, page ? [...(failures.get(code) ?? []), page] : attempted)
      }
    })
  const { pages, units, hidden, skipped } = selected.length
    ? await readPresentation(data, { ...options, rendered, targetPages: options.plan ? attempted : wanted }) : structure
  const parts = new Map<number, string>()
  for (const unit of units) {
    if (unit.location.kind !== 'page_section' || !unit.location.page) continue
    const page = unit.location.page
    if (wanted && !wanted.includes(page)) continue
    const original = parts.get(page) ?? ''
    const whole = unit.modality && rendered.has(page)
    let text = (whole ? '整页识别 ' : unit.modality ? '图片识别 ' : '') + unit.text
    if (whole && original.includes('图表缓存')) {
      const values = Array.from(original.matchAll(/=(\-?\d+(?:\.\d+)?)/g), m => Number(m[1]))
      const observed = unit.text.match(/-?\d+(?:\.\d+)?/g)?.map(Number)
      if (values.length && observed?.length && values.some(v => !observed.includes(v))) {
        text += '\n图表缓存和页面识别数字存在差异，请对照原图核实。'
      }
    }
    parts.set(page, [parts.get(page), text].filter(Boolean).join('\n'))
  }
  const covered = pages.filter(p => !wanted || wanted.includes(p.page))
  const blank = covered.filter(p => p.status === 'blank').map(p => p.page)
  const gaps = covered.filter(p => (!options.plan || selected.includes(p.page)) && (p.status === 'failed' || p.status === 'partial')).map(p => p.page)
  const unchecked = covered.filter(p => p.status !== 'blank' && !rendered.has(p.page)).map(p => p.page)
  const unselected = unchecked.filter(page => !selected.includes(page))
  const recognized = [...rendered].filter(([,caption]) => caption).map(([page]) => page)
  const notices = [
    ...(options.selection?.block === 'title' ? ['只提取明确标记为标题的文本框。'] : []),
    ...options.plan ? coverage(pages.map(p => p.page), wanted, selected) : [],
    '可见页序共 ' + pages.length + ' 页，取得内容 ' + parts.size + ' 页，跳过隐藏页 ' + hidden + ' 页和讲者备注。',
    wanted ? '仅分析指定的第 ' + pageList(wanted) + ' 页，范围内可见 ' + visible.length + ' 页。' : '',
    selected.length > 12 ? '整页图像每轮最多 12 页，可继续询问“第 ' + selected[12] + ' 到 ' + Math.min(selected[12] + 11, pages.length) + ' 页”。' : '',
    recognized.length ? '已取得整页识别的页码为 ' + pageList(recognized) + '。' : '',
    selected.length > attempted.length && attempted.length < 12 ? '受图像预算限制，本轮未处理第 ' + pageList(selected.slice(attempted.length)) + ' 页图像。' : '',
    unchecked.length ? '未核对整页版式的页码为 ' + pageList(unchecked) + '。' : '',
    ...Array.from(failures, ([code, pages]) => '第 ' + pageList(pages) + ' 页未核对（' + slideIssues[code] + '）。'),
    unselected.length ? '第 ' + pageList(unselected) + ' 页本轮仅读取文字，可指定页码或选择逐项分析。' : '',
    skipped && selected.length ? '页数超出结构检查范围，已跳过整页转换。' : '',
    blank.length ? '空白页为 ' + pageList(blank) + '。' : '',
    gaps.length ? '未能完整识别的页码为 ' + pageList(gaps) + '。' : '',
    skipped ? '达到上限，另有 ' + skipped + ' 页未检查。' : ''
  ]
  return { parts: Array.from(parts, ([page, text]) => ({ page, text })), notices: notices.filter(Boolean) }
}

async function parse(ext: string, data: Buffer, options: Options): Promise<Report> {
  switch (ext) {
    case '.ppt': return unread('请先将旧版演示文稿转换为 PPTX。')
    case '.pptx': return slides(data, options)
    case '.docx': {
      const pages = options.plan?.visual !== 'none' && options.pageImages !== false
      if (options.targetPages || (pages && options.plan?.visual === 'page')) {
        const { renderWordPages } = await import('../documents/word-render.js')
        options.check()
        if (pages) return renderWordPages(data, options)
        // Page boundaries need Writer but text-only grants never need a bitmap.
        const report = await renderWordPages(data, {...options, documentMode:'text', maxImages:0, capture:undefined})
        report.notices.push('本轮仅定位分页文字，未请求图像，未扩读全文。')
        return report
      }
      const result = await readWordBody(data, options)
      if (options.plan?.visual === 'none') result.notices.push('本轮未请求图像识别。')
      if (options.plan?.visual === 'page') result.notices.push('未授权整页图像，未核对打印版式。')
      return result
    }
    case '.xlsx': return readWorkbook(data, options.check, options.question, options.selection, options.comparison)
    case '.pdf': {
      const { readPdfPages } = await import('../kb/parsers/pdf.js')
      options.check()
      return readPdfPages(data, options.pageImages === false ? {...options,maxImages:0} : options)
    }
    case '.csv':
    case '.txt':
    case '.md': {
      if (ext === '.csv' && data.length > 512 * 1024) return unread('CSV 超过 512 KiB，请拆分后再分析。')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
      if (text.includes('\0')) return unread('无法读取，请提供 UTF-8 文本。')
      return ext === '.csv' ? readCsv(text, options.question, options.selection, options.comparison) : readLines(text, options.selection)
    }
    default: return unread('暂不支持该文档格式。')
  }
}

/** 输入已通过上传扫描。只处理当前消息授权的副本，不走知识库摄取或持久化。 */
export async function analyzeDocument(file: { name: string; mime: string; data: Buffer }, options: Options): Promise<Report> {
  let stopped = false
  const check = () => {
    stopped = true
    options.signal.throwIfAborted()
    options.check()
    stopped = false
  }
  check()
  if (file.data.length > 5 * 1024 * 1024) return unread('文件超过 5 MiB。')
  if (!file.data.length) return unread('文件为空。')
  const reasons = new Set<string>()
  const describe: VisualOptions['describe'] = async (bytes, mime, page, form) => {
    try {
      return (await (options.documentMode ? options.describe(bytes, mime, page, form) : options.describe(bytes, mime))).trim()
    } catch (error) {
      if (error instanceof Error) {
        if ('code' in error && error.code === 'quota_exceeded') reasons.add('识图配额不足')
        else if (error.name === 'TimeoutError') reasons.add('识图超时')
        else if (error.message.includes('未配置')) reasons.add('识图服务未配置')
        else if (error.message.includes('数量已达上限')) reasons.add('已达到本轮图片上限')
      }
      return ''
    }
  }

  let report: Report
  try {
    const ext = extname(file.name).toLowerCase()
    const question = options.question ?? ''
    const plan = options.documentMode && planReading({ question, mode:options.documentMode, pages:options.targetPages, full:options.full })
    if (plan && !plan.allowTransfer) return unread(plan.blocked ?? '本轮仅限本机处理，未外发。')
    const scope = plan && selection(question, ext)
    if (scope?.error) return unread(scope.error)
    const targetPages = plan ? plan.pages : ['.pptx', '.pdf'].includes(ext) ? requestedPages(question) : undefined
    if (targetPages && !['.pptx','.pdf','.docx'].includes(ext)) return unread('当前格式不支持页码定位，请指定行号或单元格。')
    if (targetPages && !targetPages.length) return unread('请按正序指定有效页码，每次至多 100 页。')
    report = await parse(ext, file.data, { ...options, check, describe, describeSlide: options.describe, targetPages,
      selection:scope, plan, maxImages:plan?.visual === 'none' ? 0 : options.maxImages })
  } catch (error) {
    if (stopped) throw error
    check()
    return unread(error instanceof Error && error.name === 'PasswordException'
      ? 'PDF 已加密，请提供解密后的副本。' : '无法读取文档，请检查文件格式、编码或完整性。')
  }
  check()
  if (reasons.size) report.notices.push([...reasons].join('、') + '。')
  const parts = report.parts.filter(part => part.text.trim())
  if (!parts.length && !report.notices.length) report.notices.push('文件无可读内容。')
  return boundDocument(parts, report.notices, { ...options, check })
}
