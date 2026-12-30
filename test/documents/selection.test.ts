import { expect, it, vi } from 'vitest'
import { analyzeDocument } from '../../src/projects/conversation-pages.js'
import { fixtures } from './fixtures.js'
const sample = fixtures()
function run(name: string, data: Buffer, question: string, options = {}) {
  return analyzeDocument({name, data, mime:''}, {
    check() {}, signal:new AbortController().signal, question, documentMode:'auto',
    describe:async () => '外部识图', ...options
  })
}
it('never expands an explicit or granted page and never calls vision in text-only mode', async () => {
  const { deck, scan, word } = await sample
  const describe = vi.fn(async () => '视觉')
  expect((await run('x.pptx', deck, '仅文字', {describe, targetPages:[1]})).parts).toEqual([{text:'目标 50',page:1}])
  expect((await run('x.pptx', deck, '第3页', {describe, targetPages:[1]})).parts).toEqual([])
  expect((await run('x.pdf', scan, '仅看文字', {describe})).parts).toEqual([])
  expect((await run('x.docx', word, '第2页', {describe})).parts).toEqual([])
  expect((await run('x.docx', word, '不要外发', {describe})).parts).toEqual([])
  expect(describe).not.toHaveBeenCalled()
})
it('selects Word pagination only on page questions and preserves scope on failure', async () => {
  const { word } = await sample
  const result = await run('x.docx', word, '只看第2页', {wordPageRender:false})
  expect(result.notices.join('')).toContain('未开启 Word 分页')
  expect(result.parts).toEqual([])
  const body = await run('x.docx', word, '提取正文', {wordPageRender:true})
  expect(body.parts[0].text).toContain('正文')
})

it('compares metadata for legacy authorization without extra image calls', async () => {
  const { deck } = await sample
  const shadow = vi.fn()
  const describe = vi.fn(async () => '图片')
  await run('x.pptx', deck, '仅读取标题', { documentMode:undefined, shadow, describe })
  expect(shadow).toHaveBeenCalledWith({ prior:3, proposed:0, changed:true })
  expect(describe).toHaveBeenCalledTimes(2)
})

it('captures only a requested image once, without turning it into an OCR or a fake text receipt', async () => {
  const { deck, scan } = await sample
  const describe = vi.fn(async () => '视觉')
  const capture = vi.fn(async () => true)
  const report = await run('x.pptx',deck,'第3页的单号',{capture, describe})
  expect(report.parts).toEqual([])
  expect(capture).toHaveBeenCalledWith(expect.any(Buffer),'image/png',3,'embeddedImage')
  expect(report.notices.join('')).not.toContain('已取得整页')
  await run('x.pdf',scan,'扫描件',{capture,describe})
  expect(capture).toHaveBeenLastCalledWith(expect.any(Buffer),'image/png',1,'pageImage')
  expect(capture).toHaveBeenCalledTimes(2)
  expect(describe).not.toHaveBeenCalled()
})
it('applies explicit paragraph, table, sheet, cell and line restrictions before summarization', async () => {
  const { word, sheet } = await sample
  const table = await run('x.docx', word, '只看第1个表格')
  expect(table.parts[0].text).toContain('表1')
  expect(table.parts[0].text).not.toMatch(/正文|外部识图/)
  expect((await run('x.xlsx',sheet,'只看工作表「内部」')).parts).toEqual([])
  const cells = await run('x.xlsx', sheet, '只看明细!B2:B3')
  expect(cells.parts[0].text).toContain('B2=18')
  expect(cells.parts[0].text).not.toMatch(/A2|B4/)
  expect((await run('x.txt',Buffer.from('PRIVATE\nok'), '只读第2行')).parts[0].text).toBe('第2行 ok')
  expect((await run('x.csv',Buffer.from('PRIVATE,9\nok,8'), '只读第2行')).parts[0].text).toBe('A2="ok" | B2="8"')
})

it('limits Word and Markdown chapter requests to a unique visible heading, even for embedded pictures',async()=>{
  const {word}=await sample
  const {default: JSZip} = await import('jszip')
  const zip = await JSZip.loadAsync(word)
  const p = (s:string) => '<w:p><w:t>'+s+'</w:t></w:p>'
  const blocks = ['第三章 介绍','PRIVATE','第四章 付款','期限 30 天','第 5 章 其他','PRIVATE']
  const read = async () => {
    zip.file('word/document.xml','<w:document><w:body>'+blocks.map(p).join('')+'</w:body></w:document>')
    return run('x.docx',await zip.generateAsync({type:'nodebuffer'}),'概括 Word 第 4 章，列出付款期限')
  }
  const result = await read()
  expect(result.parts[0].text).toContain('段落4 期限 30 天')
  expect(result.parts[0].text).not.toContain('PRIVATE')
  const lines = await run('x.md',Buffer.from(blocks.join('\n')),'只读第四章')
  expect(lines.parts[0].text).toContain('第4行 期限 30 天')
  expect(lines.parts[0].text).not.toContain('PRIVATE')
  blocks.unshift('第4章 付款')
  expect((await read()).parts).toEqual([])
  expect((await run('x.docx',word,'只看第4章')).parts).toEqual([])
})

it('reads only real title placeholders on restricted slides and rejects ambiguous line and sheet scopes',async()=>{
  const {deck,sheet} = await sample
  const {default: JSZip} = await import('jszip')
  const zip = await JSZip.loadAsync(deck)
  zip.file('ppt/slides/slide2.xml','<p:sld><p:spTree><p:sp><p:ph type="title"/><a:t>标题A</a:t></p:sp><p:sp><a:t>PRIVATE</a:t></p:sp></p:spTree></p:sld>')
  const result = await run('x.pptx',await zip.generateAsync({type:'nodebuffer'}),'仅读取标题')
  expect(result.parts).toEqual([{page:1,text:'# 标题A'}])
  expect((await run('x.xlsx',sheet,'只看工作表「明细」和「内部」')).parts).toEqual([])
  expect((await run('x.xlsx',sheet,'工作表「明细」和工作表「内部」')).parts).toEqual([])
  expect((await run('x.xlsx',sheet,'排除 B2 单元格')).parts).toEqual([])
  expect((await run('x.txt',Buffer.from('PRIVATE\nok'), '仅读第二行')).parts[0].text).toBe('第2行 ok')
  expect((await run('x.txt',Buffer.from('PRIVATE\nok'), '只读最后两行')).parts).toEqual([])
})

it('does not release images or document-wide text if the selected Word page cannot be established',async()=>{
  const {word,deck} = await sample
  const capture = vi.fn(async()=>true)
  const text = await run('x.docx',word,'只读第1页文字',{documentMode:'text',wordPageRender:true,capture})
  expect(text.parts).toEqual([])
  expect(text.notices.join('')).toContain('未请求图像')
  expect(capture).not.toHaveBeenCalled()
  const embedded = await run('x.pptx',deck,'第3页',{pageImages:false,capture})
  expect(embedded.notices.join('')).not.toMatch(/无法验证演示文稿结构|转换容器|外部引用/)
  expect(capture).toHaveBeenCalledTimes(1)
  expect(capture).toHaveBeenCalledWith(expect.any(Buffer),'image/png',3,'embeddedImage')
})
