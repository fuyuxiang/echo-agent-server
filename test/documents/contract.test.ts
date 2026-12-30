import { expect, it, vi } from 'vitest'
import { readPresentation } from '../../src/kb/parsers/pptx.js'
import { readWordBody } from '../../src/kb/parsers/docx.js'
import { readWorkbook } from '../../src/kb/parsers/xlsx.js'
import { readPdfPages } from '../../src/kb/parsers/pdf.js'
import { fixtures } from './fixtures.js'

it('exposes only visible material and keeps the random ticket inside pixels', async () => {
  const { deck, ticket, word, sheet, scan } = await fixtures()
  const describe = vi.fn(async () => '图片')
  const options = { check() {}, describe, signal: new AbortController().signal }
  const slides = await readPresentation(deck, options)
  expect(slides.pages).toHaveLength(11)
  expect(slides.hidden).toBe(1)
  expect(slides.units[0].text).toContain('目标')
  expect(describe).toHaveBeenCalledTimes(2)
  const body = await readWordBody(word, options)
  expect(body.parts[0].text).toContain('表1')
  expect(describe).toHaveBeenCalledTimes(3)
  const book = await readWorkbook(sheet, options.check, '合计')
  expect(book.parts[0].text).toContain('公式缓存 42')
  const pdf = await readPdfPages(scan, options)
  expect(pdf.parts[0].text).toContain('图片')
  expect(describe).toHaveBeenCalledTimes(4)
  const output = JSON.stringify([slides, body, book, pdf])
  expect(output).not.toContain(ticket)
  expect(output).not.toContain('PRIVATE')
})
