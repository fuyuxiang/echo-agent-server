import JSZip from 'jszip'
import { expect, it } from 'vitest'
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
