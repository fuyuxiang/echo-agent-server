import JSZip from 'jszip'
import { expect, it, vi } from 'vitest'
import { readWordBody } from '../../src/documents/core/readers/docx.js'

it('excludes inherited hidden styles, revision ranges, text boxes and hidden images from structural fallback', async () => {
  const doc = new JSZip()
  doc.file('word/styles.xml', `<w:styles>
    <w:style w:styleId="base"><w:rPr><w:vanish/></w:rPr></w:style>
    <w:style w:styleId="secret"><w:basedOn w:val="base"/></w:style>
  </w:styles>`)
  doc.file('word/_rels/document.xml.rels', '<Relationships><Relationship Id="i" Type="image" Target="media/i.png"/></Relationships>')
  doc.file('word/media/i.png', Buffer.from('89504e470d0a1a0a', 'hex'))
  doc.file('word/document.xml', `<w:document><w:body>
    <w:p><w:r><w:t>VISIBLE</w:t><a:t>SECRET_DRAWING</a:t></w:r>
      <w:r><w:rPr><w:webHidden/></w:rPr><w:t>SECRET_WEB</w:t></w:r>
      <w:r><w:rPr><w:specVanish/></w:rPr><w:t>SECRET_SPEC</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="secret"/></w:rPr><w:t>SECRET_STYLE</w:t><a:blip r:embed="i"/></w:r>
      <w:txbxContent><w:p><w:r><w:t>SECRET_BOX</w:t></w:r></w:p></w:txbxContent></w:p>
    <w:p><w:pPr><w:pStyle w:val="secret"/></w:pPr><w:r><w:t>SECRET_PARAGRAPH</w:t></w:r></w:p>
    <w:p><w:r><w:t>END</w:t></w:r></w:p>
  </w:body></w:document>`)
  const describe = vi.fn(async () => 'image')
  const result = await readWordBody(await doc.generateAsync({type:'nodebuffer'}), {check:()=>{}, describe})
  expect(result.parts[0].text).toBe('段落1 VISIBLE\n段落3 END')
  expect(describe).not.toHaveBeenCalled()
})
