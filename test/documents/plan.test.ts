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
  expect(pickVisual({ need:'page', main:false, vision:false, ocr:false })).toBe('gap')
  expect(pickVisual({ need:'page', main:false, vision:false, ocr:true })).toBe('gap')
  expect(pickVisual({ need:'image', main:true, vision:true, ocr:true })).toBe('main')
  expect(pickVisual({ need:'ocr', main:false, vision:false, ocr:true })).toBe('ocr')
  expect(pickVisual({ need:'none', main:true, vision:true, ocr:true })).toBe('skip')
})
