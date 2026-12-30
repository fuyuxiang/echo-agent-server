/**
 * XLSX 双表征解析器。
 *
 * 每个 sheet 输出两个 ParserUnit:
 *   - 一个 sheet 摘要(列名 + 行数)—— 用于"看库里有什么"的元数据检索;
 *   - 一个或多个行级 chunk —— 每行拼成可被 BM25 命中的短文本。
 *
 * 用 exceljs 流式读,避免大表把内存吃光。
 */

import { tableSums, type TableRow } from './table-sums.js'
import ExcelJS from 'exceljs'
import { attr, elements, openOffice } from './office.js'
import type { Parser, ParserUnit } from './types.js'

export const xlsxParser: Parser = {
  sourceType: 'xlsx',
  async parse(buf: Buffer): Promise<ParserUnit[]> {
    const wb = new ExcelJS.Workbook()
    // 传 Buffer 而非文件路径,避免大文件临时落盘。
    await wb.xlsx.load(buf as unknown as ArrayBuffer)
    const units: ParserUnit[] = []

    wb.eachSheet((ws) => {
      const rows: unknown[][] = []
      ws.eachRow({ includeEmpty: false }, (row) => {
        const values = (row.values as unknown[]).slice(1) // exceljs 第一项是行号
        if (values.some((v) => v !== null && v !== undefined && String(v).trim() !== '')) {
          rows.push(values.map((v) => (v == null ? '' : String(v))))
        }
      })
      if (rows.length === 0) return
      const header = rows[0]
      const body = rows.slice(1)

      // 摘要:列名 + 行数 —— 给"列出某个 sheet 里有什么"用。
      units.push({
        text: [
          `Sheet: ${ws.name}`,
          `列(${header.length}): ${header.join(' | ')}`,
          `行数: ${body.length}`
        ].join('\n'),
        location: { kind: 'page_section', page: 1, section: 'sheet-summary' }
      })

      // 行级:每行一段,便于 BM25 在具体内容上命中。
      // 单 sheet 行数过多时分批,每批最多 50 行,避免单个 chunk 超长。
      const BATCH = 50
      for (let i = 0; i < body.length; i += BATCH) {
        const slice = body.slice(i, i + BATCH)
        const lines = slice.map((r, k) => {
          const pairs = r.map((v, j) => `${header[j] ?? `列${j + 1}`}=${v}`).join(', ')
          return `第${i + k + 1}行: ${pairs}`
        })
        units.push({
          text: [`Sheet: ${ws.name}`, ...lines].join('\n'),
          location: { kind: 'page_section', page: Math.floor(i / BATCH) + 2, section: 'sheet-rows' }
        })
      }
    })

    return units
  }
}

/** 群文件只取单元格值，避免执行公式或展开未引用的内嵌文件。 */
export async function readWorkbook(data: Buffer, check: () => void, question = '') {
  const pack = await openOffice(data)
  const book = await pack.xml('xl/workbook.xml')
  if (!book) throw new Error('无法读取工作簿')
  const links = await pack.relations('xl/workbook.xml')
  const strings = await pack.xml('xl/sharedStrings.xml')
  const shared = strings && elements(strings, 'si').map(entry => elements(entry, 't').map(t => t.textContent).join(''))
  const parts: { text: string }[] = []
  const notices = ['仅用可见单元格原值，未套用显示格式。公式值为缓存，另行标注重算结果。']
  const sheets = elements(book, 'sheet').filter(s => !s.getAttribute('state') || s.getAttribute('state') === 'visible')
  const gaps = new Set<number>()
  let cellsLeft = 10000, charsLeft = 24000
  for (const [i, sheet] of sheets.entries()) {
    if (i >= 32 || cellsLeft <= 0) {
      notices.push('达到表格上限，从第 ' + (i + 1) + ' 张可见工作表起未读。')
      break
    }
    check()
    const path = links.get('worksheet:' + attr(sheet, 'id'))
    const xml = path && /^xl\/worksheets\/[^/]+\.xml$/.test(path) ? await pack.xml(path) : undefined
    if (!xml) {
      gaps.add(i + 1)
      continue
    }
    const hidden = (e: Element) => /^(1|true)$/i.test(e.getAttribute('hidden') ?? '')
    const columns = elements(xml, 'col').filter(hidden)
    const title = '工作表 ' + sheet.getAttribute('name')
    charsLeft -= title.length + 1
    const lines: string[] = []
    const table: TableRow[] = []
    for (const row of elements(xml, 'row')) {
      if (hidden(row)) continue
      const values: string[] = []
      const record: TableRow = { number: Number(row.getAttribute('r')), cells: new Map() }
      for (const cell of elements(row, 'c')) {
        const ref = cell.getAttribute('r')
        if (!ref || !/^[A-Z]{1,3}\d+$/.test(ref)) continue
        const col = [...ref.replace(/\d+$/, '')].reduce((v, c) => v * 26 + c.charCodeAt(0) - 64, 0)
        if (columns.some(c => col >= Number(c.getAttribute('min')) && col <= Number(c.getAttribute('max')))) continue
        const type = cell.getAttribute('t')
        const raw = elements(cell, 'v')[0]?.textContent
        let value = type === 's' ? shared?.[Number(raw)]
          : type === 'inlineStr' ? elements(cell, 't').map(t => t.textContent).join('')
          : type === 'b' ? raw === '1' ? 'TRUE' : 'FALSE' : raw
        if (type === 's' && value == null) gaps.add(i + 1)
        const formula = elements(cell, 'f')[0]?.textContent ?? undefined
        const column = ref.replace(/\d+$/, '')
        if (record.cells.has(column) || ref !== column + record.number) gaps.add(i+1)
        if (formula !== undefined) {
          record.cells.set(column, { value: value ?? '', formula })
          value = value == null ? '公式无缓存' : '公式缓存 ' + value
        }
        if (value != null) {
          // 相同的共享字符串可重复上万次，拼接前限制展开长度。
          const item = ref + '=' + value
          charsLeft -= values.length ? 3 : lines.length ? 1 : 0
          if (item.length > charsLeft) {
            notices.push('可见工作表 ' + (i + 1) + ' 从 ' + ref + ' 起内容已截断。')
            cellsLeft = 0
            break
          }
          if (formula === undefined) record.cells.set(column, { value })
          values.push(item)
          charsLeft -= item.length
        }
        if (--cellsLeft <= 0) {
          notices.push('仅处理至可见工作表 ' + (i + 1) + ' 的 ' + ref + '。')
          break
        }
      }
      if (values.length) {
        if (table.length && table.at(-1)!.number >= record.number) gaps.add(i+1)
        table.push(record)
        lines.push(values.join(' | '))
      }
      if (cellsLeft <= 0) break
    }
    if (lines.length) {
      const totals = tableSums(table, question, !gaps.has(i+1) && cellsLeft > 0)
      parts.push({ text: [title, ...totals, ...lines].join('\n') })
    }
  }
  if (gaps.size) notices.push('未能完整读取可见工作表 ' + [...gaps].join('、') + '。')
  return { parts, notices }
}
