import { describe, expect, it } from 'vitest'
import JSZip from 'jszip'
import { createServer } from 'node:net'
import { testConfig } from '../src/config.js'
import { probeAntivirus, scanDocument, scanSkillPackage } from '../src/security/content-scanner.js'
import { scanChatFiles } from '../src/projects/conversation-files.js'

const cfg = testConfig()

async function scanWorkbookAttachment(bytes: Buffer) {
  const skill = new JSZip()
  skill.file('SKILL.md', '# 报销技能')
  skill.file('assets/template.xlsx', bytes)
  return scanSkillPackage(await skill.generateAsync({ type: 'nodebuffer' }), cfg)
}

describe('发布前技术扫描', () => {
  it('接受仅有空 embeddings 目录的普通 PPTX，仍拒绝实际嵌入对象', async () => {
    const zip = new JSZip()
    zip.file('[Content_Types].xml', '<Types/>')
    zip.file('ppt/slides/slide1.xml', '<p:sld>普通文本幻灯片</p:sld>')
    zip.folder('ppt/embeddings')
    const clean = await scanDocument(await zip.generateAsync({type:'nodebuffer'}), 'pptx', cfg)
    expect(clean.status).toBe('passed')
    zip.file('ppt/embeddings/oleObject1.bin', Buffer.from([1,2,3]))
    const embedded = await scanDocument(await zip.generateAsync({type:'nodebuffer'}), 'pptx', cfg)
    expect(embedded.status).toBe('failed')
    expect(embedded.findings).toContainEqual(expect.objectContaining({code:'OFFICE_EMBEDDED_OBJECT',path:'ppt/embeddings/oleObject1.bin'}))
  })
  it('拒绝扩展名与真实文件魔数不一致', async () => {
    const report = await scanDocument(Buffer.from('not a pdf'), 'pdf', cfg)
    expect(report.status).toBe('failed')
    expect(report.findings).toContainEqual(expect.objectContaining({ code: 'MIME_MISMATCH' }))
  })

  it('拒绝 EICAR、PDF 主动内容与 Office 宏', async () => {
    const eicar = Buffer.from(
      'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'
    )
    expect((await scanDocument(eicar, 'txt', cfg)).status).toBe('failed')

    const pdf = await scanDocument(Buffer.from('%PDF-1.7\n/OpenAction /JavaScript'), 'pdf', cfg)
    expect(pdf.status).toBe('failed')
    expect(pdf.findings.map((item) => item.code)).toContain('PDF_JAVASCRIPT')

    const office = new JSZip()
    office.file('[Content_Types].xml', '<Types/>')
    office.file('word/document.xml', '<w:document/>')
    office.file('word/vbaProject.bin', Buffer.from([1, 2, 3]))
    const report = await scanDocument(
      await office.generateAsync({ type: 'nodebuffer' }),
      'docx',
      cfg
    )
    expect(report.status).toBe('failed')
    expect(report.findings.map((item) => item.code)).toContain('OFFICE_ACTIVE_CONTENT')
  })

  it('Skill 包拒绝密钥、破坏命令和未声明二进制', async () => {
    const zip = new JSZip()
    zip.file('SKILL.md', '---\nname: bad\nversion: 1.0.0\n---\nrm -rf /')
    zip.file('secret.txt', '-----BEGIN PRIVATE KEY-----')
    zip.file('payload.bin', Buffer.from([0, 1, 2, 3]))
    const report = await scanSkillPackage(
      await zip.generateAsync({ type: 'nodebuffer' }),
      cfg
    )
    expect(report.status).toBe('failed')
    expect(report.findings.map((item) => item.code)).toEqual(
      expect.arrayContaining(['SKILL_DANGEROUS_COMMAND', 'SKILL_SECRET', 'SKILL_BINARY_CONTENT'])
    )
  })

  it('拒绝扩展名为 xlsx 的文本和缺少工作簿的 ZIP', async () => {
    const zip = new JSZip()
    zip.file('[Content_Types].xml', '<Types/>')
    zip.file('xl/placeholder.xml', '<placeholder/>')
    const invalidAttachments = [Buffer.from('普通文本'), await zip.generateAsync({ type: 'nodebuffer' })]
    for (const bytes of invalidAttachments) {
      const report = await scanWorkbookAttachment(bytes)
      expect(report.status).toBe('failed')
      expect(report.findings).toContainEqual(expect.objectContaining({ code: 'MIME_MISMATCH', path: 'assets/template.xlsx' }))
    }
  })

  it('保留 xlsx 内部的宏、嵌入对象和病毒签名检查', async () => {
    const workbook = new JSZip()
    workbook.file('[Content_Types].xml', '<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>')
    workbook.file('xl/workbook.xml', '<workbook/>')
    workbook.file('xl/vbaProject.bin', Buffer.from([1, 2, 3]))
    workbook.file('xl/embeddings/oleObject1.bin', Buffer.from([1, 2, 3]))
    workbook.file('xl/sharedStrings.xml', 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*')
    const report = await scanWorkbookAttachment(await workbook.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
    expect(report.status).toBe('failed')
    expect(report.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'OFFICE_ACTIVE_CONTENT', path: 'assets/template.xlsx/xl/vbaProject.bin' }),
      expect.objectContaining({ code: 'OFFICE_EMBEDDED_OBJECT', path: 'assets/template.xlsx/xl/embeddings/oleObject1.bin' }),
      expect.objectContaining({ code: 'EICAR_TEST_SIGNATURE', path: 'assets/template.xlsx/xl/sharedStrings.xml' })
    ]))
    expect(report.findings.map(item => item.code)).not.toContain('MIME_MISMATCH')
  })

  it('防病毒引擎被设为必需但不可用时故障关闭', async () => {
    const report = await scanDocument(
      Buffer.from('普通文本'),
      'txt',
      testConfig({ antivirusRequired: true })
    )
    expect(report.status).toBe('failed')
    expect(report.findings).toContainEqual(
      expect.objectContaining({ code: 'ANTIVIRUS_UNAVAILABLE', severity: 'critical' })
    )
  })

  it('健康检查使用 clamd PING/PONG 验证引擎真实可达', async () => {
    const server = createServer((socket) => {
      socket.on('data', (data) => {
        if (data.toString('utf8').includes('PING')) socket.end(Buffer.from('PONG\0'))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('测试服务器端口无效')
    try {
      await expect(probeAntivirus(testConfig({
        antivirusHost: '127.0.0.1',
        antivirusPort: address.port,
        antivirusRequired: true
      }))).resolves.toBe(true)
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) =>
        error ? reject(error) : resolve()))
    }
  })
  it('checks large text entries and compressed virus signatures rather than skipping them',async()=>{
    const zip=new JSZip()
    zip.file('large.md','x'.repeat(2*1024*1024+1)+'\nrm -rf /')
    zip.file('virus.txt','X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*')
    const report=await scanSkillPackage(await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'}),cfg)
    expect(report.status).toBe('failed')
    expect(report.findings.map(f=>f.code)).toEqual(expect.arrayContaining(['SKILL_DANGEROUS_COMMAND','EICAR_TEST_SIGNATURE']))
  })

})
describe('Office 解析前的解压限制', () => {
  it('在 CRC 校验前限制群文件实际展开总量，普通资料仍按自己的上限扫描', async () => {
    const zip = new JSZip()
    zip.file('[Content_Types].xml', '<Types/>')
    zip.file('ppt/presentation.xml', '<p:presentation/>')
    const sheet = Buffer.alloc(1024 * 1024)
    for (let i = 0; i < 32; i++) zip.file('ppt/media/image' + i + '.png', sheet)
    const data = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 1 } })
    const result = await scanDocument(data, 'pptx', cfg, 'chat')
    expect(result.status).toBe('failed')
    expect(result.findings.map(f => f.code)).toContain('OFFICE_SCAN_LIMIT')
    expect((await scanDocument(data, 'pptx', cfg)).status).toBe('passed')
  }, 15000)

  it('拒绝包含超量零字节条目的聊天文档', async () => {
    const zip = new JSZip()
    zip.file('[Content_Types].xml', '<Types/>')
    for (let i = 0; i < 2000; i++) zip.file('word/empty-' + i + '.xml', '')
    const result = await scanDocument(await zip.generateAsync({type:'nodebuffer'}), 'docx', cfg, 'chat')
    expect(result.status).toBe('failed')
    expect(result.findings.map(f => f.code)).toContain('OFFICE_SCAN_LIMIT')
    const file = { name: '过多部件.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      base64: await zip.generateAsync({type:'base64'}) }
    await expect(scanChatFiles([file], cfg)).rejects.toThrow(/32 MiB、2000 项/)
  })
})
