import { randomUUID } from 'node:crypto'
import { createCanvas } from '@napi-rs/canvas'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { presentation } from '../fixtures/project-presentation.js'

// One raster XObject. The ticket cannot be answered using a PDF text layer.
function rasterPdf(jpeg: Buffer) {
  const paint = 'q 500 0 0 100 0 0 cm /I Do Q'
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 100] /Contents 4 0 R /Resources << /XObject << /I 5 0 R >> >> >>',
    '<< /Length ' + paint.length + ' >>\nstream\n' + paint + '\nendstream',
    '<< /Type /XObject /Subtype /Image /Width 500 /Height 100 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpeg.length + ' >>\nstream\n' + jpeg.toString('latin1') + '\nendstream'
  ]
  let out = '%PDF-1.5\n', table = 'xref\n0 6\n0000000000 65535 f \n'
  for (const [i, body] of bodies.entries()) {
    table += String(out.length).padStart(10, '0') + ' 00000 n \n'
    out += (i+1) + ' 0 obj\n' + body + '\nendobj\n'
  }
  return Buffer.from(out + table + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + out.length + '\n%%EOF', 'latin1')
}

export async function fixtures() {
  const ticket = randomUUID().slice(0, 8)
  const canvas = createCanvas(500, 100)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, 500, 100)
  ctx.fillStyle = 'black'
  ctx.font = '32px sans-serif'
  ctx.fillText('Actual 42   ID ' + ticket, 10, 60)
  const png = canvas.toBuffer('image/png')
  const zip = presentation()
  zip.folder('ppt/embeddings')
  zip.file('ppt/slides/slide2.xml', '<p:sld><p:spTree><p:sp><a:t>目标 50</a:t></p:sp></p:spTree></p:sld>')
  zip.file('ppt/slides/slide1.xml', '<p:sld><p:spTree><p:sp><a:prstGeom prst="book"/></p:sp></p:spTree></p:sld>')
  zip.file('ppt/media/image3.png', png)
  const deck = await zip.generateAsync({ type: 'nodebuffer' })
  zip.file('ppt/embeddings/object.bin', 'PRIVATE')
  const unsafeDeck = await zip.generateAsync({ type: 'nodebuffer' })
  const doc = new JSZip()
  doc.file('[Content_Types].xml', '<Types/>')
  doc.file('word/document.xml', '<w:document><w:body><w:p><w:t>正文</w:t><w:ins><w:t>PRIVATE</w:t></w:ins><a:blip r:embed="i"/></w:p><w:tbl><w:tr><w:tc><w:t>目标</w:t></w:tc></w:tr></w:tbl></w:body></w:document>')
  doc.file('word/_rels/document.xml.rels', '<Relationships><Relationship Id="i" Type="image" Target="media/i.png"/></Relationships>')
  doc.file('word/media/i.png', png)
  const book = new ExcelJS.Workbook()
  const table = book.addWorksheet('明细')
  table.addRows([['类别','金额'], ['A', 18], ['B', 24], ['合计', { formula: 'SUM(B2:B3)', result: 42 }]])
  book.addWorksheet('内部', { state:'hidden' }).addRow(['PRIVATE'])
  return { ticket, deck, unsafeDeck, word: await doc.generateAsync({ type:'nodebuffer' }),
    scan: rasterPdf(canvas.toBuffer('image/jpeg')), sheet: Buffer.from(await book.xlsx.writeBuffer()) }
}
