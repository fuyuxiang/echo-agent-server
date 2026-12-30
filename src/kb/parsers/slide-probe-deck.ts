import JSZip from 'jszip'

/** Exercise the same empty embeddings directory emitted by common PPTX writers.
 * The middle half of the page is dark; the white label stays above its centre. */
export async function slideProbeDeck(): Promise<Buffer> {
  const zip = new JSZip()
  const ns = 'http://schemas.openxmlformats.org'
  const rel = ns + '/officeDocument/2006/relationships'
  const type = 'application/vnd.openxmlformats-officedocument.presentationml'
  const link = (kind: string, target: string) => `<Relationships xmlns="${ns}/package/2006/relationships">
    <Relationship Id="rId1" Type="${rel}/${kind}" Target="${target}"/>
  </Relationships>`

  zip.folder('ppt/embeddings')
  zip.file('[Content_Types].xml', `<Types xmlns="${ns}/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Override PartName="/ppt/presentation.xml" ContentType="${type}.presentation.main+xml"/>
    <Override PartName="/ppt/slides/slide1.xml" ContentType="${type}.slide+xml"/>
  </Types>`)
  zip.file('_rels/.rels', link('officeDocument', 'ppt/presentation.xml'))
  zip.file('ppt/_rels/presentation.xml.rels', link('slide', 'slides/slide1.xml'))
  zip.file('ppt/presentation.xml', `<p:presentation xmlns:p="${ns}/presentationml/2006/main" xmlns:r="${rel}">
    <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
    <p:sldSz cx="9144000" cy="5143500"/><p:notesSz cx="6858000" cy="9144000"/>
  </p:presentation>`)
  zip.file('ppt/slides/slide1.xml', `<p:sld xmlns:p="${ns}/presentationml/2006/main" xmlns:a="${ns}/drawingml/2006/main">
    <p:cSld>
      <p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></p:bgPr></p:bg>
      <p:spTree>
        <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>
        <p:sp>
          <p:nvSpPr><p:cNvPr id="2" name="Probe"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
          <p:spPr>
            <a:xfrm><a:off x="2286000" y="1285875"/><a:ext cx="4572000" cy="2571750"/></a:xfrm>
            <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
            <a:solidFill><a:srgbClr val="122437"/></a:solidFill>
          </p:spPr>
          <p:txBody><a:bodyPr anchor="t"/><a:p><a:r>
            <a:rPr sz="1800"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr>
            <a:t>EchoPilot</a:t>
          </a:r></a:p></p:txBody>
        </p:sp>
      </p:spTree>
    </p:cSld>
  </p:sld>`)
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}
