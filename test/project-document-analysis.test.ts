import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { expect, it, vi } from 'vitest'
import { png, presentation, picture } from './fixtures/project-presentation.js'

async function analyze(name: string, data: Buffer, options: Partial<{
  signal: AbortSignal
  describe: (image: Buffer, mime: string) => Promise<string>
  check: () => void
}> = {}) {
  const { analyzeDocument } = await import('../src/projects/conversation-pages.js')
  return analyzeDocument({ name, mime: 'application/octet-stream', data }, {
    signal: new AbortController().signal,
    check: () => {},
    describe: async () => '流程图',
    ...options
  })
}

it('reports every visible slide, including blank and unreadable pages without reading external, cropped or hidden images', async () => {
  const zip = presentation()
  zip.file('ppt/slides/_rels/slide9.xml.rels', '<Relationships><Relationship Id="image" Type="image" TargetMode="External" Target="../media/image9.png"/></Relationships>')
  zip.file('ppt/slides/slide4.xml', '<p:sld><p:cSld><p:spTree>'+picture.replace('</p:blipFill>', '<a:srcRect l="20000"/></p:blipFill>')+'</p:spTree></p:cSld></p:sld>')
  const describe = vi.fn(async () => '截图文字')
  const { parts, notices } = await analyze('deck.pptx', await zip.generateAsync({ type: 'nodebuffer' }), { describe })
  expect(describe.mock.calls).toEqual([[png, 'image/png']])
  expect(parts.map(p => p.page)).toEqual([1, 2, 3, 5, 6, 7, 8, 11])
  expect(parts[2].text).toContain('截图文字')
  expect(JSON.stringify({ parts, notices })).not.toContain('PRIVATE')
  const status = notices.join(' ')
  expect(status).toContain('11 页')
  expect(status).toMatch(/空白.*10/)
  expect(status).toMatch(/未.*4.*9/)
  expect(status).toMatch(/未.*整页/)
})

it('keeps original text after image failure without echoing provider errors', async () => {
  const zip = presentation()
  const describe = async () => { throw new Error('PRIVATE_SERVICE_RESPONSE') }
  const result = await analyze('deck.pptx', await zip.generateAsync({ type: 'nodebuffer' }), { describe })
  expect(result.parts[0].text).toContain('首页')
  expect(result.notices.join('')).toMatch(/未.*3.*9/)
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
})

it('stops on signal cancellation and revocation after a visual request', async () => {
  const data = await presentation().generateAsync({ type: 'nodebuffer' })
  const controller = new AbortController()
  controller.abort()
  const describe = vi.fn(async () => '文字')
  await expect(analyze('deck.pptx', data, { signal: controller.signal, describe })).rejects.toThrow()
  expect(describe).not.toHaveBeenCalled()
  const check = () => { if (describe.mock.calls.length) throw new Error('revoked') }
  await expect(analyze('deck.pptx', data, { check, describe })).rejects.toThrow('revoked')
  expect(describe).toHaveBeenCalledTimes(1)
})

it('does not guess slide order or expose orphan slides when the manifest is missing', async () => {
  const zip = presentation()
  zip.remove('ppt/presentation.xml')
  const result = await analyze('deck.pptx', await zip.generateAsync({ type: 'nodebuffer' }))
  expect(result.parts).toEqual([])
  expect(result.notices.join('')).toMatch(/无法|失败/)
})

it('keeps line locations and reports unsupported, oversized, empty or invalid input', async () => {
  const { parts } = await analyze('readme.MD', Buffer.from('# 标题\n\n内容'))
  expect(parts[0].text).toContain('3')
  expect(parts[0].text).toContain('内容')
  const long = await analyze('long.txt', Buffer.from('字'.repeat(30000)))
  expect(long.parts.map(p => p.text).join('').length).toBeLessThanOrEqual(24000)
  expect(long.notices.join('')).toContain('截断')
  for (const data of [Buffer.alloc(0), Buffer.from([255, 255]), Buffer.alloc(6 * 1024 * 1024)]) {
    const result = await analyze('empty.txt', data)
    expect(result.parts).toEqual([])
    expect(result.notices.length).toBeGreaterThan(0)
  }
  expect((await analyze('old.ppt', png)).notices.join('')).toMatch(/pptx/i)
})

it('retains quoted commas, embedded newlines and actual column positions in CSV', async () => {
  const { parts } = await analyze('a.csv', Buffer.from('名称,金额(元)\r\n"甲,乙\n丙",16.00\r\n'))
  const text = parts.map(p => p.text).join(' ')
  expect(text).toMatch(/名称.*金额\(元\).*甲,乙.*丙.*B2.*16\.00/s)
  expect((await analyze('broken.csv', Buffer.from('a,b\n"unterminated'))).notices.join('')).toMatch(/无法|失败/)
})

it('keeps XLSX units, cells, cached values and formula gaps, excluding hidden rows, columns and sheets', async () => {
  const wb = new ExcelJS.Workbook()
  const sheet = wb.addWorksheet('月报')
  sheet.addRow(['项目', '金额（元）', 'PRIVATE'])
  sheet.getColumn(3).hidden = true
  sheet.addRow(['PRIVATE', 32]).hidden = true
  sheet.addRow(['甲', { formula: '1+2', result: 3 }])
  sheet.addRow(['乙', { formula: 'SUM(B3)' }])
  wb.addWorksheet('PRIVATE', { state: 'hidden' }).addRow(['PRIVATE'])
  const result = await analyze('report.xlsx', Buffer.from(await wb.xlsx.writeBuffer()))
  const text = result.parts.map(p => p.text).join(' ')
  expect(text).toMatch(/月报.*金额（元）.*B3.*缓存.*3.*B4.*无缓存/s)
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
  expect(result.notices.join('')).toMatch(/重算|合计/)
})

it('reads only Word body paragraphs, cells and their images, with no invented page numbers', async () => {
  const zip = new JSZip()
  zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>总览</w:t></w:r><w:del><w:r><w:t>PRIVATE</w:t></w:r></w:del></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>成本</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>五元</w:t><w:drawing><a:blip r:embed="r"/></w:drawing></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')
  zip.file('word/comments.xml', '<w:t>PRIVATE</w:t>')
  zip.file('word/_rels/document.xml.rels', '<Relationships><Relationship Id="r" Type="image" Target="media/p.png"/></Relationships>')
  zip.file('word/media/p.png', png)
  const result = await analyze('brief.docx', await zip.generateAsync({ type: 'nodebuffer' }))
  expect(result.parts.every(part => !part.page)).toBe(true)
  expect(result.parts.map(p => p.text).join('')).toMatch(/段.*总览.*表.*成本.*五元.*流程图/s)
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
})

it('preserves PDF page locations and text even when rendering or vision fails', async () => {
  const data = await readFile(join(__dirname, 'fixtures/sample.pdf'))
  const describe = vi.fn(async () => { throw new Error('PRIVATE') })
  const result = await analyze('report.pdf', data, { describe })
  expect(result.parts.map(p => p.page)).toEqual([1, 2])
  expect(describe).toHaveBeenCalledTimes(2)
  expect(result.notices.join('')).toMatch(/未.*1.*2/)
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
})

it('caps repeated embedded images, reports all unread slide positions and never analyzes alternate fallback content', async () => {
  const zip = presentation()
  const fallback = '<mc:AlternateContent><mc:Choice><p:sp><a:t>展示</a:t></p:sp></mc:Choice><mc:Fallback><p:sp><a:t>PRIVATE_FALLBACK</a:t></p:sp></mc:Fallback></mc:AlternateContent>'
  zip.file('ppt/slides/slide3.xml', '<p:sld><p:cSld><p:spTree>' + fallback + picture.repeat(13) + '</p:spTree></p:cSld></p:sld>')
  const describe = vi.fn(async () => '图片')
  const result = await analyze('deck.pptx', await zip.generateAsync({ type: 'nodebuffer' }), { describe })
  expect(describe.mock.calls.length).toBeLessThanOrEqual(12)
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
  expect(result.notices.join('')).toMatch(/未.*3.*9/)
})

it('reports a chart title without any cached values as partial, and keeps the axis number format', async () => {
  const zip = presentation()
  zip.file('ppt/charts/chart1.xml', '<c:chartSpace><c:chart><c:title><a:t>销售额</a:t></c:title><c:plotArea><c:valAx><c:numFmt formatCode="0.00 万元"/></c:valAx><c:lineChart><c:ser><c:val><c:numRef><c:f>PRIVATE_FORMULA</c:f></c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>')
  const result = await analyze('deck.pptx', await zip.generateAsync({ type: 'nodebuffer' }))
  expect(result.parts.find(p => p.page === 8)?.text).toMatch(/销售额.*万元/s)
  expect(result.notices.join('')).toMatch(/未.*8/)
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
})

it('limits expanded Excel shared strings and identifies the first truncated cell', async () => {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('月报')
  for (let i = 0; i < 10; i++) ws.addRow(['客户'.repeat(5000)])
  const { parts, notices } = await analyze('big.xlsx', Buffer.from(await wb.xlsx.writeBuffer()))
  expect(parts[0].text.length).toBeLessThanOrEqual(24000)
  expect(notices.join('')).toMatch(/A3.*截断/)
})

it('keeps message, file and page references when reading a presentation with the group attachment adapter', async () => {
  const { analyzeFiles } = await import('../src/projects/conversation-analysis.js')
  const caption = vi.fn(async () => '图文说明')
  const deps = { vlmClient: { configured: true, caption }, ocrClient: { configured: false } } as unknown as Parameters<typeof analyzeFiles>[0]
  const source = { messageId: 'message', fileId: 'file', revision: 1 }
  const data = await presentation().generateAsync({ type: 'nodebuffer' })
  const signal = new AbortController().signal
  const result = await analyzeFiles(deps, [source], () => ({
    name: 'deck.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', data
  }), signal, () => {})
  expect(result.observations.find(o => o.page === 3)).toMatchObject({ messageId: source.messageId, fileId: source.fileId, text: expect.stringContaining('图文说明') })
  expect(result.observations.find(o => o.page === 8)?.text).toContain('58.2')
  expect(caption).toHaveBeenCalledTimes(2)
  expect(caption).toHaveBeenCalledWith(png, 'image/png', expect.any(String), expect.any(Number), signal)
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
})

it('omits Word drawings explicitly marked hidden', async () => {
  const zip = new JSZip()
  zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>正文</w:t><w:drawing><wp:inline><wp:docPr hidden="1"/><a:blip r:embed="r"/></wp:inline></w:drawing></w:r></w:p></w:body></w:document>')
  zip.file('word/_rels/document.xml.rels', '<Relationships><Relationship Id="r" Type="image" Target="media/p.png"/></Relationships>')
  zip.file('word/media/p.png', png)
  const describe = vi.fn(async () => 'PRIVATE')
  const result = await analyze('brief.docx', await zip.generateAsync({ type: 'nodebuffer' }), { describe })
  expect(describe).not.toHaveBeenCalled()
  expect(result.parts[0].text).toContain('正文')
})

it('rejects a late PDF rendering after cancellation and releases the document', async () => {
  const { PDFParse } = await import('pdf-parse')
  const data = await readFile(join(__dirname, 'fixtures/sample.pdf'))
  const controller = new AbortController()
  const describe = vi.fn(async () => 'PRIVATE')
  const dispose = vi.spyOn(PDFParse.prototype, 'destroy')
  let releasedDuringRender = false
  const render = vi.spyOn(PDFParse.prototype, 'getScreenshot').mockImplementationOnce(async () => {
    controller.abort(new Error('cancelled'))
    releasedDuringRender = dispose.mock.calls.length > 0
    return { pages: [{ data: png }] } as Awaited<ReturnType<typeof PDFParse.prototype.getScreenshot>>
  })
  try {
    await expect(analyze('report.pdf', data, { signal: controller.signal, describe })).rejects.toThrow('cancelled')
    expect(releasedDuringRender).toBe(true)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(render).toHaveBeenCalledTimes(1)
    expect(describe).not.toHaveBeenCalled()
  } finally {
    dispose.mockRestore()
    render.mockRestore()
  }
})

it('retains PDF text after a single raster failure and reports encrypted PDFs separately', async () => {
  const { PDFParse } = await import('pdf-parse')
  const data = await readFile(join(__dirname, 'fixtures/sample.pdf'))
  const render = vi.spyOn(PDFParse.prototype, 'getScreenshot').mockRejectedValueOnce(new Error('PRIVATE_RENDER'))
  const info = vi.spyOn(PDFParse.prototype, 'getInfo')
  try {
    const result = await analyze('report.pdf', data)
    expect(result.parts).toHaveLength(2)
    expect(result.parts[0].text).toContain('Sample PDF - Page 1')
    expect(result.parts[1].text).toContain('流程图')
    expect(result.notices.join('')).toMatch(/未.*1/)
    expect(JSON.stringify(result)).not.toContain('PRIVATE_RENDER')
    info.mockRejectedValueOnce(Object.assign(new Error('PRIVATE_PASSWORD'), { name: 'PasswordException' }))
    const locked = await analyze('report.pdf', data)
    expect(locked.parts).toHaveLength(0)
    expect(locked.notices.join('')).toContain('加密')
  } finally {
    render.mockRestore()
    info.mockRestore()
  }
})

it('bounds inflated Office parts and continues reading later visible slides', async () => {
  const zip = presentation()
  zip.file('ppt/slides/slide3.xml', '<p:sld><p:sp><a:t>PRIVATE_OVERSIZED' + ' '.repeat(3 * 1024 * 1024) + '</a:t></p:sp></p:sld>')
  zip.file('ppt/media/image9.png', Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)]))
  const data = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const describe = vi.fn(async () => 'PRIVATE_IMAGE')
  const result = await analyze('deck.pptx', data, { describe })
  expect(describe).not.toHaveBeenCalled()
  expect(result.parts.at(-1)?.text).toContain('正文12')
  expect(result.notices.join('')).toMatch(/未.*3.*9/)
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
})
