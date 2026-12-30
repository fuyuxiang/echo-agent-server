import ExcelJS from 'exceljs'
import { expect, it } from 'vitest'
import { analyzeDocument } from '../src/projects/conversation-pages.js'

const analyze = async (name:string, data: Buffer, question = '请汇总全表合计') => {
  const result = await analyzeDocument({name, data, mime:''}, {
    signal:new AbortController().signal, check() {}, describe: async () => '', question
  })
  return [...result.parts.map(p=>p.text), ...result.notices].join('\n')
}

it('sums exact signed decimals including quoted thousands, preserving CSV units, column and source records', async () => {
  const text = await analyze('cost.csv', Buffer.from('客户,成本（元）,账号\n"甲,乙","1,010.20",0001\n丙,-10.19,0002\n'))
  expect(text).toMatch(/成本（元）.*B2.*B3.*1000\.01/s)
  expect(text).not.toMatch(/账号.*合计[ =为]+3/)
  expect(text).not.toContain('未计算全表合计')
  expect(await analyze('decimal.csv',Buffer.from('金额\n0.1\n0.2'))).toMatch(/合计[ =为]+0\.3\b/)
})

it('recalculates an explicit SUM and distinguishes stale cached totals from visible detail', async () => {
  const wb = new ExcelJS.Workbook()
  const sheet = wb.addWorksheet('成本表')
  sheet.addRows([['名称','成本（万元）'],['甲', 5.20],['乙', -1.08],['合计',{formula:'SUM(B2:B3)',result:9.9}]])
  const text = await analyze('cost.xlsx',Buffer.from(await wb.xlsx.writeBuffer()))
  expect(text).toMatch(/成本表.*成本（万元）.*B2.*B3.*4\.12/s)
  expect(text).toMatch(/B4.*缓存.*9\.9.*差异/s)
  expect(text).not.toMatch(/合计[ =为]+14\.02/)
})

it('declines unsupported formulas, mixed units, conditional filters and truncated samples', async () => {
  const wb = new ExcelJS.Workbook()
  wb.addWorksheet('订单').addRows([['金额（元）'],[12],[{formula:'1+1',result:2}]])
  for (const text of [
    await analyze('formula.xlsx',Buffer.from(await wb.xlsx.writeBuffer())),
    await analyze('mixed.csv',Buffer.from('金额\n2元\n2万元')),
    await analyze('filter.csv',Buffer.from('名称,金额\n甲,1\n乙,2'),'只合计甲的金额'),
    await analyze('big.csv',Buffer.from('金额\n' + '1\n'.repeat(501))),
    await analyze('total.csv',Buffer.from('客户,金额\n甲,2\n小计,2\n乙,5'))
  ]) {
    expect(text).toContain('无法可靠合计')
    expect(text).not.toMatch(/合计[ =为]+\d/)
  }
})

it('uses only visible detail and reports the inclusion rule and source rows', async () => {
  const wb = new ExcelJS.Workbook()
  const sheet=wb.addWorksheet('公开')
  sheet.addRows([['名称','数量（件）'],['甲',5],['PRIVATE',70],['乙',2]])
  sheet.getRow(3).hidden=true
  const text=await analyze('items.xlsx',Buffer.from(await wb.xlsx.writeBuffer()))
  expect(text).toMatch(/可见.*数量（件）.*B2.*B4.*合计[ =为]+7/s)
  expect(text).not.toContain('PRIVATE')
})

it('indexes an explicit CSV project asset as table rows with their original cell positions', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { sourceTypeFromName, parseDocument } = await import('../src/kb/ingest/parse.js')
  const dir = await mkdtemp(join(tmpdir(), 'echo-csv-'))
  try {
    expect(sourceTypeFromName('公开.CSV')).toBe('txt')
    const path=join(dir,'test.csv')
    await writeFile(path, '名字,金额（元）\n"甲,乙",2.01')
    const result = await parseDocument(path,'txt','公开.CSV','doc')
    expect(result.blocks[0].kind).toBe('table')
    expect(JSON.stringify(result.blocks)).toMatch(/金额（元）.*A2=.*甲,乙.*B2=.*2\.01/)
    await writeFile(path,'金额\n'+'1\n'.repeat(501))
    await expect(parseDocument(path,'txt','big.csv','doc')).rejects.toThrow(/501/)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
