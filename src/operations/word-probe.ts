import JSZip from 'jszip'

// A real page break, a table and forbidden runs/parts. Only FIRST and SECOND
// may survive preflight, in that order and on different pages.
export async function wordProbe() {
  const zip = new JSZip()
  const ns = 'http://schemas.openxmlformats.org'
  const w = ns + '/wordprocessingml/2006/main'
  const rel = ns + '/officeDocument/2006/relationships'
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml'
  const extra = ['header','footer','comments']
  zip.file('[Content_Types].xml', `<Types xmlns="${ns}/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Override PartName="/word/document.xml" ContentType="${mime}.document.main+xml"/>
    ${extra.map(tag => `<Override PartName="/word/${tag}.xml" ContentType="${mime}.${tag}+xml"/>`).join('')}
  </Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="${ns}/package/2006/relationships">
    <Relationship Id="d" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`)
  zip.file('word/_rels/document.xml.rels', `<Relationships xmlns="${ns}/package/2006/relationships">
    ${extra.map(tag => `<Relationship Id="${tag}" Type="${rel}/${tag}" Target="${tag}.xml"/>`).join('')}</Relationships>`)
  const run = (label: string) => `<w:r><w:rPr><w:rFonts w:ascii="Liberation Sans"/><w:sz w:val="42"/></w:rPr><w:t>${label}</w:t></w:r>`
  zip.file('word/document.xml', `<w:document xmlns:w="${w}" xmlns:r="${rel}"><w:body>
    <w:p>${run('FIRST')}<w:ins w:id="1">${run('SECRET_INS')}</w:ins><w:del w:id="2"><w:r><w:delText>SECRET_DEL</w:delText></w:r></w:del>
    <w:r><w:rPr><w:vanish/></w:rPr><w:t>SECRET_HIDDEN</w:t></w:r><w:r><w:commentReference w:id="0"/></w:r>
    <w:r><w:br w:type="page"/></w:r></w:p>
    <w:tbl><w:tblGrid><w:gridCol w:w="6000"/></w:tblGrid><w:tr><w:tc><w:p>${run('SECOND')}</w:p></w:tc></w:tr></w:tbl>
    <w:sectPr><w:headerReference w:type="default" r:id="header"/><w:footerReference w:type="default" r:id="footer"/></w:sectPr>
  </w:body></w:document>`)
  for (const [part, tag] of [['header','hdr'],['footer','ftr']]) {
    zip.file('word/' + part + '.xml', `<w:${tag} xmlns:w="${w}"><w:p>${run('SECRET_' + tag)}</w:p></w:${tag}>`)
  }
  zip.file('word/comments.xml', `<w:comments xmlns:w="${w}"><w:comment w:id="0"><w:p>${run('SECRET_COMMENT')}</w:p></w:comment></w:comments>`)
  return zip.generateAsync({type:'nodebuffer'})
}
