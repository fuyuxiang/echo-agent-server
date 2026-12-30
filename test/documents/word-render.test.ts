import JSZip from 'jszip'
import { expect, it, vi } from 'vitest'
import { renderWordPages } from '../../src/documents/word-render.js'
import { prepareOfficeRender } from '../../src/documents/core/render-preflight.js'
import { wordProbe } from '../../src/operations/word-probe.js'

async function edit(part: string, replace: (xml:string) => string) {
  const doc = await JSZip.loadAsync(await wordProbe())
  doc.file(part, replace(await doc.file(part)?.async('string') ?? ''))
  return doc.generateAsync({type:'nodebuffer'})
}

it('builds a fresh, body-only Word document with visible anchors and no hidden markers', async () => {
  const result = await prepareOfficeRender(await wordProbe(), 'docx')
  if ('error' in result) throw Error(result.error)
  const zip = await JSZip.loadAsync(result.bytes)
  expect(Object.keys(zip.files).filter(p => !zip.files[p].dir).sort()).toEqual(['[Content_Types].xml', '_rels/.rels', 'word/document.xml'])
  const body = await zip.file('word/document.xml')!.async('text')
  expect(body).toMatch(/FIRST.*<w:br.*page.*<w:tbl.*SECOND/s)
  expect(body).not.toMatch(/SECRET|Reference|vanish|<w:ins|<w:del|<w:move/)
  expect(result.text?.replace(/\s/g,'')).toBe('FIRSTSECOND')
})

it('stops on unsafe references, invalid format, unverified visibility, missing fonts or unsupported layout', async () => {
  const doc = 'word/document.xml'
  for (const [data, error] of [
    [await edit('word/_rels/document.xml.rels', () => '<Relationships><Relationship TargetMode="External" Target="https://private.invalid"/></Relationships>'), 'unsafe_link'],
    [await edit('word/embeddings/payload.bin', () => 'private'), 'unsafe_object'],
    [await edit(doc, x => x.replace('Liberation Sans','UnknownMissingFont')), 'word_font'],
    [await edit(doc, x => x.replace('<w:t>FIRST', '<w:drawing/><w:t>FIRST')), 'word_layout'],
    [await edit('word/styles.xml', () => '<w:styles><w:style><w:rPr><w:vanish/></w:rPr></w:style></w:styles>'), 'word_visibility'],
    [await wordProbe(), 'invalid_package']
  ] as const) {
    const format = error === 'invalid_package' ? 'pptx' : 'docx'
    expect(await prepareOfficeRender(data, format)).toEqual({error})
  }
})

// Small two-page Writer stand-in. Deliberate marker substitution must prevent
// *both* text and pixel use even if the user requested just the other page.
function pdf(second = 'SECOND') {
  const resources = '/MediaBox [0 0 600 800] /Resources << /Font << /F << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>'
  const stream = (s:string) => {
    const draw = 'BT /F 20 Tf 80 720 Td (' + s + ') Tj ET'
    return '<< /Length ' + draw.length + ' >>\nstream\n' + draw + '\nendstream'
  }
  let data = '%PDF-1.4\n', table = 'xref\n0 7\n0000000000 65535 f \n'
  for (const [i, item] of [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /Contents 5 0 R ' + resources + ' >>',
    '<< /Type /Page /Parent 2 0 R /Contents 6 0 R ' + resources + ' >>',
    stream('FIRST'), stream(second)
  ].entries()) {
    table += String(data.length).padStart(10,'0') + ' 00000 n \n'
    data += (i+1) + ' 0 obj\n' + item + '\nendobj\n'
  }
  return Buffer.from(data + table + 'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF')
}

function options() {
  return { signal: new AbortController().signal, check: () => {}, wordPageRender: true, describe: vi.fn(async () => '可见标记') }
}

it('binds the requested Word page to its original table row, never sends another page or a caption twice', async () => {
  const opts = options()
  const capture = vi.fn(async () => true)
  const convert = vi.fn(async () => pdf())
  const result = await renderWordPages(await wordProbe(), {...opts, capture, targetPages:[2]}, convert)
  expect(convert).toHaveBeenCalledOnce()
  expect(capture).toHaveBeenCalledWith(expect.any(Buffer), 'image/png', 2, 'pageImage')
  expect(opts.describe).not.toHaveBeenCalled()
  expect(result.parts).toHaveLength(1)
  expect(result.parts[0].text).toMatch(/本次渲染第 2 页.*表 1 第 1 行.*SECOND/s)
  expect(JSON.stringify(result)).not.toMatch(/FIRST|SECRET|已识别|已看图/)
})

it('refuses mismatched, invalid or out-of-range pages without substituting full text', async () => {
  const opts = options()
  for (const [targetPages, bytes] of [[[1],pdf('SECRET')], [[2],Buffer.from('%PDF-')], [[3],pdf()]] as const) {
    const result = await renderWordPages(await wordProbe(), {...opts, targetPages:[...targetPages]}, async () => bytes)
    expect(result.parts).toEqual([])
    expect(result.notices.length).toBeGreaterThan(0)
    expect(JSON.stringify(result)).not.toMatch(/FIRST|SECRET/)
  }
  expect(opts.describe).not.toHaveBeenCalled()
})

it('retains safe paragraphs on failed pagination, honors the kill switch and rechecks revocation', async () => {
  const opts = options()
  const convert = vi.fn(async () => 'worker_unavailable' as const)
  const data = await wordProbe()
  await renderWordPages(data, {...opts, wordPageRender: false}, convert)
  expect(convert).not.toHaveBeenCalled()
  const reply = await renderWordPages(data, opts, convert)
  expect(JSON.stringify(reply.parts)).toContain('FIRST')
  expect(JSON.stringify(reply)).not.toMatch(/SECRET|本次渲染第/)
  expect(reply.notices.join('')).toContain('无法确认打印效果')
  const controller = new AbortController()
  await expect(renderWordPages(data, {...opts, signal:controller.signal}, async () => {
    controller.abort()
    return pdf()
  })).rejects.toThrow()
  expect(opts.describe).not.toHaveBeenCalled()
})

it('keeps text-only requests image-free, marks an image limit and never expands a block selection', async () => {
  const opts = options()
  const data = await wordProbe()
  const convert = vi.fn(async () => pdf())
  const block = await renderWordPages(data, {...opts, selection:{block:'table',rows:[1,1]}}, convert)
  expect(JSON.stringify(block.parts)).not.toContain('FIRST')
  expect(convert).not.toHaveBeenCalled()
  const text = await renderWordPages(data, {...opts, documentMode:'text', targetPages:[2]}, convert)
  expect(text.parts[0].text).toContain('SECOND')
  expect(opts.describe).not.toHaveBeenCalled()
  const result = await renderWordPages(data, {...opts, maxImages:1}, convert)
  expect(opts.describe).toHaveBeenCalledTimes(1)
  expect(result.notices.join('')).toMatch(/第 2 页.*未核对/)
})

it('checks Writer independently and redacts internal conversion failures', async () => {
  const { createWordHealth } = await import('../../src/operations/document-health.js')
  const run = vi.fn().mockResolvedValueOnce('word_font').mockRejectedValueOnce(Error('/private/secret'))
  const word = createWordHealth(true, run)
  expect(await word.check()).toMatchObject({status:'unavailable',code:'word_font'})
  expect(JSON.stringify(await word.check())).not.toMatch(/secret/)
  expect((await createWordHealth(false,run).check()).status).toBe('disabled')
  expect(run).toHaveBeenCalledTimes(2)
})

it('rejects a shifted explicit page break even if concatenated visible text is identical', async () => {
  const opts = options()
  const data = await edit('word/document.xml', xml => xml.replace('>FIRST<','>FIRSTS<').replace('>SECOND<','>ECOND<'))
  const result = await renderWordPages(data, {...opts,targetPages:[2]}, async () => pdf())
  expect(result.parts).toEqual([])
  expect(opts.describe).not.toHaveBeenCalled()
})

it('can locate page two using isolated text pagination without taking a screenshot or authorizing a visual request', async () => {
  const worker = await import('../../src/kb/parsers/slide-socket.js')
  const { PDFParse } = await import('pdf-parse')
  const { analyzeDocument } = await import('../../src/projects/conversation-pages.js')
  const convert = vi.spyOn(worker,'convertWithWorker').mockResolvedValue(pdf())
  const raster = vi.spyOn(PDFParse.prototype,'getScreenshot')
  vi.stubEnv('ECHO_SLIDE_RENDER_SOCKET','/isolated/mock.sock')
  try {
    const opts = options()
    const capture = vi.fn(async () => true)
    const output = await analyzeDocument({name:'x.docx',mime:'',data:await wordProbe()},
      {...opts, documentMode:'text', pageImages:false, question:'只看第 2 页文字', capture})
    expect(output.parts.map(p => p.page)).toEqual([2])
    expect(output.parts[0].text).toContain('SECOND')
    expect(JSON.stringify(output)).not.toContain('FIRST')
    expect(convert).toHaveBeenCalledOnce()
    expect(raster).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
    expect(opts.describe).not.toHaveBeenCalled()
    expect(output.notices.join('')).toContain('未请求图像')
  } finally {
    raster.mockRestore()
    convert.mockRestore()
    vi.unstubAllEnvs()
  }
})
