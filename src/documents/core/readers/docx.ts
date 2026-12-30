import { includes } from '../locations.js'
import { children, elements, openOffice, type ReadOptions } from './office.js'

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
    const filter = options.selection
    if (filter?.block && (isTable !== (filter.block === 'table') || !includes(filter.rows, isTable ? table : paragraph))) continue
    const content = (node: Element) => elements(node, 't').map(t => t.textContent).join('').trim()
    const text = isTable ? elements(block, 'tr').map((row, i) =>
      '行' + (i + 1) + ' ' + elements(row, 'tc').map(content).join(' | ')
    ).join('\n') : content(block)
    if (text) lines.push(label + ' ' + text)
    for (const blip of elements(block, 'blip')) {
      const description = images++ < Math.min(12, options.maxImages ?? 12) ? await pack.image(blip, refs, options, paragraph + table, images) : ''
      if (description) lines.push(label + ' 图片 ' + description)
      else if (description !== null && options.maxImages !== 0) gaps.add(label)
    }
  }
  const notices = ['仅解析正文段落和表格，未读批注、修订和页眉页脚。']
  if (gaps.size) {
    const range = [...gaps].slice(0, 24).join('、')
    notices.push('图片未识别位置为' + range + (gaps.size > 24 ? '等 ' + gaps.size + ' 处' : '') + '。')
  }
  return { parts: [{ text: lines.join('\n') }], notices }
}
