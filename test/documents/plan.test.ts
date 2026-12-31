import { it, expect } from 'vitest'
import { planReading, requestedPages, pickVisual } from '../../src/documents/core/index.js'

it('restricts explicit ranges, does not invent absent permissions or cross-document scope', () => {
  expect(requestedPages('只看第2至3页')).toEqual([2,3])
  expect(planReading({ question:'仅第2页', pages:[1] }).blocked).toBeTruthy()
  expect(planReading({ question:'只看第2页', multiFile:true }).blocked).toBeTruthy()
  expect(planReading({ question:'不要上传' }).allowTransfer).toBe(false)
  expect(planReading({ question:'仅看文字', mode:'layout' }).visual).toBe('none')
  expect(planReading({ question:'只看第一页' }).pages).toEqual([1])
  expect(planReading({ question:'只看第7-3页' }).blocked).toBeTruthy()
})
it('prefers authorized and verified transport and never sends unrequested pixels', () => {
  for (const need of ['page','image','ocr'] as const) {
    expect(pickVisual({need,main:false})).toBe('gap')
    expect(pickVisual({need,main:true})).toBe('main')
    const legacy = {need,main:false,vision:true,ocr:true}
    expect(pickVisual(legacy)).toBe('gap')
  }
  expect(pickVisual({need:'none',main:true})).toBe('skip')
})

it('respects page ranges even with bare numbers, Chinese ordinals or English page syntax',()=>{
  for (const question of ['只读2–4页','第 2 页至第 4 页','仅第二页到第四页','仅看第２～４页','read pages 2-4 only']) {
    expect(planReading({question}).pages,question).toEqual([2,3,4])
  }
  expect(planReading({question:'第十二页和第十五页'}).pages).toEqual([12,15])
  expect(planReading({question:'看前3页'}).pages).toEqual([1,2,3])
  expect(planReading({question:'只看第 2 页',pages:[1,2,3]}).pages).toEqual([2])
  for (const question of ['只看最后一页','仅第2页和最后一页','跳过第2页','只看第01页至第3页，排除第2页',
    '第2、4页','前101页','仅第2页和第零页','第2页到第4页之外','第二章到第三章的第一页之外']) {
    expect(planReading({question}).blocked,question).toBeTruthy()
  }
  expect(planReading({question:'第2页',pages:[2,2]}).blocked).toBeTruthy()
  expect(planReading({question:'仅处理B2:C4',multiFile:true}).blocked).toBeTruthy()
})

it('uses position and print questions for layout, and respects explicit text-only and local-only wording',()=>{
  for (const question of ['这份 Word 打印后签名会跑到下一页吗？','标题在哪里','编号在第2页的哪儿','第2页，编号在哪儿？',
    '扫描合同编号和盖章位置','逐页对比版式','Word 会跨页吗']) {
    expect(planReading({question}).visual,question).toBe('page')
  }
  for (const question of ['标题是什么','只提取原文','仅文字，标题在什么位置','只读文字，不传图','只看第2页的标题',
    '只提取各页标题','不要把图片传给模型','仅读取文字']) {
    expect(planReading({question}).visual,question).toBe('none')
  }
  expect(planReading({question:'概括 Word 第4章，列出付款期限'}).visual).toBe('none')
  expect(planReading({question:'只提取标题',mode:'layout'}).visual).toBe('none')
  expect(planReading({question:'抄录图里的编号'}).visual).toBe('ocr')
  expect(planReading({question:'请勿发送给外部服务'}).allowTransfer).toBe(false)
})

it('never allows restricted files to leave the host, including indirect upload instructions', () => {
  for (const question of ['不要将文件上传到云端','不要把附件发给模型','禁止外传','仅限本机处理',
    '不要联网，只看第 2 页','只在本地阅读','do not send the document','offline only']) {
    expect(planReading({question}).allowTransfer,question).toBe(false)
  }
  expect(planReading({question:'不发图片，只读文字'})).toMatchObject({visual:'none',allowTransfer:true})
})
