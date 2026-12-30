import { access, copyFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { renderSlides } from '../../src/kb/parsers/slide-render.js'
import { presentation } from '../fixtures/project-presentation.js'

async function deck(extra?: string) {
  const zip = presentation()
  zip.file('[Content_Types].xml', '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml" PartName="/ppt/presentation.xml"/></Types>')
  zip.file('ppt/slides/slide2.xml', '<p:sld><p:cSld><p:spTree><p:sp><a:t>首页</a:t></p:sp></p:spTree></p:cSld></p:sld>')
  zip.folder('ppt/embeddings')
  if (extra) zip.file(extra, '<Relationships><Relationship TargetMode="External" Target="https://example.invalid/a"/></Relationships>')
  return zip.generateAsync({ type: 'nodebuffer' })
}

const check = () => {}
const signal = new AbortController().signal
const convert = async (dir: string) => copyFile('test/fixtures/sample.pdf', join(dir, 'deck.pdf'))

it('checks PDF page count before disclosing any pixels and removes work folders on failure', async () => {
  const run = vi.fn(convert)
  const describe = vi.fn(async () => '图文')
  const result = await renderSlides(await deck(), 11, [1, 2], { signal, check, describe }, run)
  expect(result.size).toBe(0)
  expect(describe).not.toHaveBeenCalled()
  await expect(access(run.mock.calls[0][0])).rejects.toThrow()
})

it('renders selected visible pages even with an empty embeddings directory', async () => {
  const describe = vi.fn(async (data: Buffer, mime: string) => {
    expect(mime).toBe('image/png')
    expect(data.readUInt32BE(20)).toBeGreaterThan(900)
    return '图文'
  })
  const result = await renderSlides(await deck(), 2, [2], { signal, check, describe }, convert)
  expect([...result]).toEqual([[2, '图文']])
  expect(describe).toHaveBeenCalledOnce()
})

it('fails closed on external relations or macros, aborts and cleans up after loss of access', async () => {
  const run = vi.fn(convert)
  const describe = vi.fn(async () => '图文')
  for (const part of ['ppt/vbaProject.bin', 'ppt/_rels/any.xml.rels', 'ppt/embeddings/book.xlsx']) {
    expect((await renderSlides(await deck(part), 2, [1], { signal, check, describe }, run)).size).toBe(0)
  }
  expect(run).not.toHaveBeenCalled()
  const controller = new AbortController()
  let work = ''
  await expect(renderSlides(await deck(), 2, [1, 2], { signal: controller.signal, check, describe }, async dir => {
    work = dir
    expect((await readFile(join(dir, 'deck.pptx'))).length).toBeGreaterThan(100)
    controller.abort()
  })).rejects.toThrow()
  expect(describe).not.toHaveBeenCalled()
  await expect(access(work)).rejects.toThrow()
})

it('keeps chart originals and page images separate and flags conflicting numbers', async () => {
  const renderer = await import('../../src/kb/parsers/slide-render.js')
  const render = vi.spyOn(renderer, 'renderSlides').mockResolvedValue(new Map([[3, '截图文字'], [8, '金额为 59.2 元'], [9, '决策流程图']]))
  try {
    const { analyzeDocument } = await import('../../src/projects/conversation-pages.js')
    const describe = vi.fn(async () => 'duplicate')
    const result = await analyzeDocument({ name: 'deck.pptx', mime: '', data: await deck() }, { signal, check, describe })
    expect(render).toHaveBeenCalledOnce()
    expect(describe).not.toHaveBeenCalled()
    expect(result.parts.find(p => p.page === 8)?.text).toMatch(/58\.2.*整页.*59\.2.*差异/s)
    expect(result.notices.join('')).toMatch(/整页.*3、8、9/)
  } finally { render.mockRestore() }
})

it('returns actionable, redacted per-stage reasons and keeps normal document fallback', async () => {
  const { analyzeDocument } = await import('../../src/projects/conversation-pages.js')
  const describe = vi.fn(async () => '可见图')
  const notices: string[] = []
  const options = { signal, check, describe, onSlideFailure: (code: string, page?: number) => notices.push(code + ':' + (page ?? '-')) }
  const valid = await deck()
  await renderSlides(valid, 12, [1], options, convert)
  await renderSlides(valid, 2, [1], options, async () => {})
  await renderSlides(valid, 2, [1], options, async () => { throw Error('PRIVATE') })
  await renderSlides(await deck('ppt/embeddings/book.xlsx'), 2, [1], options, convert)
  expect(notices).toEqual(['page_count_mismatch:-', 'missing_pdf:-', 'conversion_failed:-', 'unsafe_object:-'])
  expect(describe).not.toHaveBeenCalled()
  const external = await deck('ppt/_rels/any.xml.rels')
  const reply = await analyzeDocument({ name: 'review.pptx', mime: '', data: external }, { signal, check, describe, full:true })
  expect(reply.notices.join('')).toContain('外部链接')
  expect(reply.notices.join('')).not.toMatch(/example\.invalid|PRIVATE/)
  expect(reply.parts.length).toBeGreaterThan(0)
})

it('keeps an available page when vision is empty or fails on another page', async () => {
  const errors: unknown[] = []
  const onSlideFailure = (code: string, page?: number) => errors.push([code, page])
  const describe = vi.fn().mockResolvedValueOnce('ok').mockRejectedValueOnce(new Error('secret')).mockResolvedValueOnce('')
  const pages = await renderSlides(await deck(), 2, [1,2], { signal, check, describe, onSlideFailure }, convert)
  expect([...pages]).toEqual([[1,'ok']])
  await renderSlides(await deck(), 2, [1], { signal, check, describe, onSlideFailure }, convert)
  expect(errors).toEqual([['vision_failed',2],['vision_empty',1]])
})

it('includes plain text slides when the user explicitly asks to review entire pages', async () => {
  const renderer = await import('../../src/kb/parsers/slide-render.js')
  const render = vi.spyOn(renderer, 'renderSlides').mockResolvedValue(new Map())
  try {
    const { analyzeDocument } = await import('../../src/projects/conversation-pages.js')
    const file = { name: 'deck.pptx', mime: '', data: await deck() }
    for (const question of ['分析简报', '请核对整页', '按页读取简报', '请逐页分析']) {
      await analyzeDocument(file, { signal, check, describe: async () => '', question })
      const pages = render.mock.calls.at(-1)![2]
      expect(pages.includes(1)).toBe(question !== '分析简报')
      expect(pages).not.toContain(10) // blank
    }
  } finally { render.mockRestore() }
})

it('routes the verified page to direct vision without invoking description or page cache', async () => {
  const describe = vi.fn(async () => 'unexpected')
  const capture = vi.fn(async () => true)
  const pageRead = Object.assign(vi.fn(async () => 'unexpected'), { record: vi.fn() })
  const result = await renderSlides(await deck(), 2, [2], { signal, check, describe, capture, pageRead, documentMode: true }, convert)
  expect([...result]).toEqual([[2, '']])
  expect(capture).toHaveBeenCalledWith(expect.any(Buffer), 'image/png', 2, 'pageImage')
  expect(describe).not.toHaveBeenCalled()
  expect(pageRead).not.toHaveBeenCalled()
})
