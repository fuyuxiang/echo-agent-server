import JSZip from 'jszip'
import { expect, it } from 'vitest'
import { readPresentation } from '../../src/kb/parsers/pptx.js'
import { slideProbeDeck } from '../../src/kb/parsers/slide-probe-deck.js'

it('builds a single readable self-check slide with an empty embeddings folder and no external links', async () => {
  const data = await slideProbeDeck()
  const { pages, units, hidden, skipped } = await readPresentation(data)
  expect(pages).toMatchObject([{ page: 1, status: 'read', images: 0 }])
  expect([hidden, skipped]).toEqual([0, 0])
  expect(units.map(unit => unit.text)).toEqual(['EchoPilot'])
  const zip = await JSZip.loadAsync(data)
  expect(zip.files['ppt/embeddings/'].dir).toBe(true)
  expect(zip.file(/^ppt\/embeddings\//)).toHaveLength(0)
  for (const file of zip.file(/\.rels$/)) {
    expect(await file.async('string')).not.toMatch(/TargetMode|Target="(?:[a-z]+:|\/\/)/i)
  }
})
