import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { parseDocument } from '../../src/kb/ingest/parse.js'
import { chunkBlocks } from '../../src/kb/ingest/chunk.js'
import { pptxParser } from '../../src/kb/parsers/pptx.js'
import { png, presentation } from '../fixtures/project-presentation.js'

it('uses presentation order, reads visible tables and chart cache, excludes hidden and unreferenced content', async () => {
  const units = await pptxParser.parse(await presentation().generateAsync({ type: 'nodebuffer' }), { docId: 'doc', fileName: 'report.pptx' })
  const at = (page: number) => units.filter(u => u.location.kind === 'page_section' && u.location.page === page).map(u => u.text).join('\n')
  expect(at(1)).toContain('首页 & 概览')
  expect(at(2)).toContain('正文1')
  expect(at(5)).toContain('销量 | 32 万')
  expect(at(8)).toMatch(/金额（元）.*本期.*一月.*58\.2/s)
  expect(at(11)).toContain('正文12')
  expect(JSON.stringify(units)).not.toContain('PRIVATE')
})

it('includes image-only pages in project ingestion and counts blank pages separately from failures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'echo-pptx-'))
  try {
    const file = join(directory, 'report.pptx')
    const zip = presentation()
    zip.remove('ppt/slides/slide7.xml')
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }))
    const caption = vi.fn(async () => '图中有三个步骤')
    const plain = await parseDocument(file, 'pptx', 'report.pptx', 'doc', { vlmClient: { configured: true, model: 'test', caption } })
    expect(caption).not.toHaveBeenCalled()
    expect(plain.pages?.[2]).toMatchObject({ page: 3, status: 'failed', images: 1 })
    const result = await parseDocument(file, 'pptx', 'report.pptx', 'doc', { describe: caption })
    expect(caption.mock.calls).toEqual([[png, 'image/png'], [png, 'image/png']])
    expect(result.pageCount).toBe(11)
    expect(result.pages).toHaveLength(11)
    expect(result.pages?.[6]).toMatchObject({ page: 7, status: 'failed' })
    expect(result.pages?.[9]).toMatchObject({ page: 10, status: 'blank' })
    expect(result.blocks.filter(b => b.kind === 'caption').map(b => b.page)).toEqual([3, 9])
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps the source page of short adjacent slides after chunking', () => {
  expect(chunkBlocks([1, 2].map(page => ({ kind: 'para', page, text: '短句' + page }))).map(chunk => chunk.page)).toEqual([1, 2])
})
