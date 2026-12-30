import { it, expect } from 'vitest'
import { analyzeDocument } from '../../src/projects/conversation-pages.js'
import { fixtures } from './fixtures.js'
import { tableComparison, type Comparison } from '../../src/documents/core/readers/table-sums.js'
async function read(name:string,data:Buffer,comparison:Comparison) {
  const result = await analyzeDocument({name,mime:'',data},{check(){},signal:new AbortController().signal,
    question:'对比这两份报表的金额差异',documentMode:'auto',describe:async()=>'',comparison})
  return result.parts.map(p=>p.text).join('\n')
}
it('subtracts visible cells in fixed-point only when the same header and unit occur once per input', async () => {
  const first = tableComparison('金额差异')!
  const { sheet } = await fixtures()
  await read('表.xlsx',sheet,first)
  const compare = (csv:string) => read('表.csv',Buffer.from(csv),tableComparison('金额差异',first.totals)!)
  expect(await compare('金额\n41.9\n0.08')).toContain('附件 2 减附件 1，金额 41.98 − 42 = -0.02')
  for (const csv of ['金额（万元）\n1','金额,金额\n1,2','金额\n2元','金额\n1\n小计\n5','金额\n1\n\n2']) {
    expect(await compare(csv)).not.toContain('附件 2 减附件 1')
  }
  expect(tableComparison('请总结')).toBeUndefined()
})
