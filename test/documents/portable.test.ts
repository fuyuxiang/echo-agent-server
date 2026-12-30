import { expect, it } from 'vitest'
import { boundDocument } from '../../src/documents/core/segments.js'
import { readPresentation } from '../../src/documents/core/readers/pptx.js'
import { readCsv } from '../../src/documents/core/readers/text.js'
import { planReading, visualPages } from '../../src/documents/core/index.js'
import fixture from './portable.json'

it('selects relevant chunks after truncating the document at the shared budget', async () => {
  const doc = await boundDocument([{text:'X'.repeat(3000), page:1}, {text:'目标 42', page:2}],[],{check(){}, question:'目标',budget:12})
  expect(doc.parts.at(-1)).toEqual({page:2,text:'目标 42'})
})
it('has the same plan, visible content and totals as the portable fixture', async () => {
  const { pages, units } = await readPresentation(Buffer.from(fixture.pptx,'base64'))
  expect(units.map(u => [u.location.page, u.text])).toEqual(fixture.visible)
  for (const {question,expected} of fixture.cases) {
    expect(visualPages(planReading({question}), pages)).toEqual(expected)
  }
  expect(await readCsv(fixture.csv,'合计')).toEqual(fixture.totals)
})
