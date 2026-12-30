import { readFile } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { analyzeDocument } from '../src/projects/conversation-pages.js'
import { presentation } from './fixtures/project-presentation.js'

const file = (name: string, data: Buffer) => ({ name, data, mime: '' })
const options = { signal: new AbortController().signal, check() {}, describe: async () => '图文' }

it('routes only selected visible slides and images, reporting missing ranges explicitly', async () => {
  const describe = vi.fn(options.describe)
  const deck = file('deck.pptx', await presentation().generateAsync({type:'nodebuffer'}))
  const report = await analyzeDocument(deck, { ...options, describe, question: '请补读第 8 到 11 页' })
  expect(report.parts.map(p => p.page)).toEqual([8,9,11])
  expect(describe).toHaveBeenCalledOnce()
  expect(report.notices.join('')).toMatch(/8.*11.*空白.*10/)
  const none = await analyzeDocument(deck, { ...options, describe, question: '请看第 42 页' })
  expect(none.parts).toHaveLength(0)
  expect(describe).toHaveBeenCalledOnce()
  expect(none.notices.join('')).toContain('42')
})

it('reads selected PDF pages without sending other image pages to the visual model',async () => {
  const describe = vi.fn(options.describe)
  const data = await readFile('test/fixtures/sample.pdf')
  const report = await analyzeDocument(file('doc.pdf', data), { ...options, describe, question: '第2页说什么' })
  expect(report.parts.map(p => p.page)).toEqual([2])
  expect(report.parts[0].text).toContain('Page 2')
  expect(describe).toHaveBeenCalledOnce()
})

const long = Array.from({length:500}, (_, i) => '常规说明'.repeat(22) + (i === 499 ? '终章资金归集' : '')).join('\n')

it('ranks later text on quick questions and discloses the subset', async () => {
  const result = await analyzeDocument(file('terms.md',Buffer.from(long)), {...options, question:'终章资金归集如何操作'})
  expect(JSON.stringify(result.parts)).toMatch(/第500行.*终章资金归集/)
  expect(result.notices.join('')).toMatch(/按问题|片段/)
})

it('batches every segment in full mode and reports missing or invented extracts',async () => {
  const summarize = vi.fn(async (parts: { text:string }[]) => parts.map((p,i) => i === 0 ? '伪造文本' : p.text.slice(-30)))
  const result = await analyzeDocument(file('terms.md',Buffer.from(long)), { ...options, full:true, summarize })
  expect(summarize.mock.calls.length).toBeGreaterThan(2)
  expect(summarize.mock.calls.map(([parts])=>parts.map(p=>p.text).join('')).join('')).toContain('终章资金归集')
  expect(result.parts.map(p=>p.text).join('').length).toBeLessThanOrEqual(24000)
  expect(JSON.stringify(result.parts)).not.toContain('伪造文本')
  expect(result.notices.join('')).toMatch(/批.*未.*片段/)
})

it('checks revocation immediately after each long document batch',async () => {
  let allowed = true
  const summarize = vi.fn(async () => { allowed = false; return [] })
  await expect(analyzeDocument(file('terms.md',Buffer.from(long)), { ...options, full:true, summarize,
    check() { if (!allowed) throw new Error('revoked') } })).rejects.toThrow('revoked')
  expect(summarize).toHaveBeenCalledOnce()
})
