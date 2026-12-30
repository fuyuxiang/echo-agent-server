import { tableSums, type TableRow } from './table-sums.js'
import type { Parser, ParserUnit } from './types.js'

export const textParser: Parser = {
  sourceType: 'txt',
  async parse(buf) {
    const text = buf.toString('utf8')
    const paras = text.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean)
    let offset = 0
    return paras.map<ParserUnit>(p => {
      const unit: ParserUnit = { text: p, location: { kind: 'plain', offset, length: p.length } }
      offset += p.length + 2 // 估算,plain 不强求精确
      return unit
    })
  }
}

export function readLines(text: string) {
  const lines = []
  let number = 0
  for (const line of text.split(/\r\n?|\n/, 24001)) {
    if (number === 24000) return { parts: [{ text: lines.join('\n') }], notices: ['超过 24000 行，后续内容已截断。'] }
    number++
    if (line.trim()) lines.push('第' + number + '行 ' + line)
  }
  return { parts: [{ text: lines.join('\n') }], notices: [] }
}

export async function readCsv(text: string, question = '') {
  const { parseString } = await import('fast-csv')
  const column = (n: number): string => (n > 26 ? column(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(65 + (n - 1) % 26)
  const rows: string[] = []
  const notices = ['按 CSV 记录编号。']
  const table: TableRow[] = []
  let wide = false
  for await (const row of parseString<string[], string[]>(text, { maxRows: 501 })) {
    if (rows.length === 500) {
      notices.push('第 501 条记录起未读。')
      break
    }
    if (row.length > 128) wide = true
    table.push({ number: rows.length + 1, cells: new Map(row.slice(0, 128).map((value: string, i: number) =>
      [column(i + 1), { value }])) })
    rows.push(row.slice(0, 128).map((v: string, index: number) =>
      column(index + 1) + (rows.length + 1) + '=' + JSON.stringify(v)
    ).join(' | '))
  }
  if (wide) notices.push('仅读取前 128 列。')
  const totals = tableSums(table, question, notices.length === 1)
  return { parts: [{ text: [...totals, ...rows].join('\n') }], notices }
}
