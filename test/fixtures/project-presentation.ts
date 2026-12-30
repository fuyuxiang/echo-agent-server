import JSZip from 'jszip'

export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlFrtcAAAAASUVORK5CYII=', 'base64')
export const picture = '<p:pic><p:blipFill><a:blip r:embed="image"/></p:blipFill></p:pic>'
const text = (value: string) => `<p:sp><p:txBody><a:p><a:r><a:t>${value}</a:t></a:r></a:p></p:txBody></p:sp>`
const rel = (id: string, type: string, target: string) =>
  `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`

export function presentation() {
  const zip = new JSZip()
  const order = [2, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  zip.file('[Content_Types].xml', '<Types/>')
  zip.file('ppt/presentation.xml', `<p:presentation><p:sldIdLst>${order.map(i => `<p:sldId id="${255+i}" r:id="s${i}"/>`).join('')}</p:sldIdLst></p:presentation>`)
  zip.file('ppt/_rels/presentation.xml.rels', `<Relationships>${order.map(i => rel('s'+i, 'slide', `slides/slide${i}.xml`)).join('')}</Relationships>`)
  const slides: Record<number, string> = {
    2: text('首页 &amp; 概览') + '<p:sp><p:nvSpPr><p:cNvPr hidden="1"/></p:nvSpPr><a:t>PRIVATE_SHAPE</a:t></p:sp>',
    3: picture,
    5: '<p:graphicFrame><a:tbl><a:tr><a:tc><a:t>销量</a:t></a:tc><a:tc><a:t>32 万</a:t></a:tc></a:tr></a:tbl></p:graphicFrame>',
    8: '<p:graphicFrame><c:chart r:id="graph"/></p:graphicFrame>',
    9: picture,
    10: '',
    11: text('PRIVATE_HIDDEN') + picture
  }
  for (const i of order) {
    zip.file(`ppt/slides/slide${i}.xml`, `<p:sld${i === 11 ? ' show="0"' : ''}><p:cSld><p:spTree>${slides[i] ?? text('正文'+i)}</p:spTree></p:cSld></p:sld>`)
    zip.file(`ppt/slides/_rels/slide${i}.xml.rels`, `<Relationships>${rel('graph', 'chart', '../charts/chart1.xml')}${rel('image', 'image', '../media/image'+i+'.png')}</Relationships>`)
    zip.file(`ppt/media/image${i}.png`, i === 11 ? Buffer.concat([png, Buffer.from('PRIVATE')]) : png)
  }
  zip.file('ppt/charts/chart1.xml', '<c:chartSpace><c:chart><c:title><a:t>金额（元）</a:t></c:title><c:plotArea><c:lineChart><c:ser><c:tx><c:v>本期</c:v></c:tx><c:cat><c:strLit><c:pt idx="0"><c:v>一月</c:v></c:pt></c:strLit></c:cat><c:val><c:numRef><c:f>PRIVATE_FORMULA</c:f><c:numCache><c:pt idx="0"><c:v>58.2</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>')
  zip.file('ppt/slides/slide99.xml', `<p:sld>${text('PRIVATE_ORPHAN')}</p:sld>`)
  zip.file('ppt/notesSlides/notesSlide3.xml', `<p:notes>${text('PRIVATE_NOTES')}</p:notes>`)
  return zip
}
