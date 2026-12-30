import mammoth from 'mammoth'
import { children, elements, openOffice, type ReadOptions } from './office.js'
import type { Parser, ParserUnit } from './types.js'

type SectionKind = 'heading-1' | 'heading-2' | 'heading-3' | 'paragraph' | 'list-item'

interface HtmlBlock { tag: 'h1' | 'h2' | 'h3' | 'p' | 'li'; text: string }

function htmlToBlocks(html: string): HtmlBlock[] {
  const re = /<(h1|h2|h3|p|li)[^>]*>([\s\S]*?)<\/\1>/gi
  const out: HtmlBlock[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const tag = m[1].toLowerCase() as HtmlBlock['tag']
    const text = m[2].replace(/<[^>]+>/g, '').trim()
    if (text) out.push({ tag, text })
  }
  return out
}

export const docxParser: Parser = {
  sourceType: 'docx',
  async parse(buf) {
    const { value: html } = await mammoth.convertToHtml({ buffer: buf })
    return htmlToBlocks(html).map<ParserUnit>(b => {
      const section: SectionKind =
        b.tag === 'h1' ? 'heading-1' :
        b.tag === 'h2' ? 'heading-2' :
        b.tag === 'h3' ? 'heading-3' :
        b.tag === 'li'  ? 'list-item' : 'paragraph'
      return { text: b.text, location: { kind: 'page_section', section } }
    })
  }
}

/** 群内只读正文，按原段落、表格和图片位置引用。 */
export async function readWordBody(data: Buffer, options: ReadOptions) {
  const pack = await openOffice(data)
  const document = await pack.xml('word/document.xml')
  const body = document && elements(document, 'body')[0]
  if (!body) throw new Error('无法读取 Word 正文')
  const refs = await pack.relations('word/document.xml')
  for (const tag of ['del', 'moveFrom', 'ins', 'moveTo', 'Fallback']) {
    for (const node of elements(body, tag)) node.parentNode?.removeChild(node)
  }
  for (const property of elements(body, 'docPr')) {
    if (/^(1|true|on)$/i.test(property.getAttribute('hidden')?.trim() ?? '')) {
      const drawing = property.parentNode
      drawing?.parentNode?.removeChild(drawing)
    }
  }
  for (const node of elements(body, 'vanish')) {
    const run = node.parentNode?.parentNode
    run?.parentNode?.removeChild(run)
  }
  const lines: string[] = []
  const gaps = new Set<string>()
  let paragraph = 0, table = 0, images = 0
  for (const block of children(body)) {
    const isTable = block.localName === 'tbl'
    if (!isTable && block.localName !== 'p') continue
    const label = isTable ? '表' + ++table : '段落' + ++paragraph
    const content = (node: Element) => elements(node, 't').map(t => t.textContent).join('').trim()
    const text = isTable ? elements(block, 'tr').map((row, i) =>
      '行' + (i + 1) + ' ' + elements(row, 'tc').map(content).join(' | ')
    ).join('\n') : content(block)
    if (text) lines.push(label + ' ' + text)
    for (const blip of elements(block, 'blip')) {
      const description = images++ < 12 ? await pack.image(blip, refs, options, paragraph + table, images) : ''
      if (description) lines.push(label + ' 图片 ' + description)
      else gaps.add(label)
    }
  }
  const notices = ['仅解析正文段落和表格，未读批注、修订和页眉页脚。']
  if (gaps.size) {
    const range = [...gaps].slice(0, 24).join('、')
    notices.push('图片未识别位置为' + range + (gaps.size > 24 ? '等 ' + gaps.size + ' 处' : '') + '。')
  }
  return { parts: [{ text: lines.join('\n') }], notices }
}
