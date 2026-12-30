import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PDFParse } from 'pdf-parse'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { testConfig } from '../../src/config.js'
import { openDb, type DB } from '../../src/db/index.js'
import { resolveChatConfig } from '../../src/models/chat-config.js'
import { recordProbe, documentCapabilities } from '../../src/models/document-capabilities.js'
import { runScopedPdfTrial } from '../../src/models/document-file-input.js'
import { probeAnswer } from './probe.js'

let db: DB
const cfg = testConfig({ chatModel:'trial', chatKey:'fixture-key', chatBaseUrl:'https://approved.test/v1',
  scopedFileInput:true, directDocumentVision:true })
const warn = vi.fn()
const trial = (patch: Record<string,unknown> = {}) => runScopedPdfTrial(db,cfg,{
  origin:'https://approved.test',source:'synthetic',format:'pdf',wholeDocument:true,
  revision:documentCapabilities(db,cfg,resolveChatConfig(db,cfg)).revision,
  retentionHours:1,maxRetentionHours:2,deleteSupported:true,consented:true,...patch
},warn)
function upstream(options: {textOnly?:boolean; omitDeletion?:boolean; fail?:boolean} = {}) {
  let pages: {marker:string; pixels:string}[] = []
  const transport = vi.fn(async (url:string, init:RequestInit)=>{
    expect(url.startsWith('https://approved.test/v1/')).toBe(true)
    expect(init.redirect).toBe('error')
    if (url.endsWith('/files')) {
      const file = (init.body as FormData).get('file') as File
      const bytes = Buffer.from(await file.arrayBuffer())
      const pdf = new PDFParse({data:new Uint8Array(bytes)})
      try {
        const result = await pdf.getText()
        expect(result.pages).toHaveLength(2)
        expect(result.pages.map(page=>page.text.trim())).toEqual(pages.map(p=>p.marker))
        const previews = await pdf.getScreenshot({scale:1,imageBuffer:true,imageDataUrl:false})
        const content = [{text:'{}'}] as any[]
        for (const preview of previews.pages) {
          const canvas = createCanvas(336,160)
          canvas.getContext('2d').drawImage(await loadImage(Buffer.from(preview.data)),0,-60)
          content.push({type:'image_url',image_url:{url:canvas.toDataURL('image/png')}})
        }
        const response = await probeAnswer({messages:[{content}]})
        const {observations} = JSON.parse((await response.json()).choices[0].message.content)
        pages = observations.map(({text}:any,i:number)=>({pixels:text,marker:result.pages[i].text.trim()}))
      } finally { await pdf.destroy() }
      return Response.json({id:'file-abc'})
    }
    if (init.method === 'DELETE') return Response.json({id:'file-abc',deleted:!options.omitDeletion})
    const body = JSON.parse(String(init.body))
    const parts = body.messages[0].content
    if (parts[1].type === 'file') {
      if (options.fail) return Response.json({}, {status:503})
      expect(parts[1].file).toEqual({file_id:'file-abc'})
      if (options.textOnly) pages = pages.map(p=>({...p,pixels:''}))
    } else {
      const result = await probeAnswer({messages:[{content:[{text:'{}'},...parts.slice(1)]}]})
      const {observations} = JSON.parse((await result.json()).choices[0].message.content)
      pages = observations.map(({text}:any,i:number)=>({pixels:text,marker:parts[1+2*i].text}))
    }
    return Response.json({choices:[{message:{content:JSON.stringify({pages})}}],usage:{prompt_tokens:150,completion_tokens:20}})
  })
  vi.stubGlobal('fetch',transport)
  return transport
}

beforeEach(()=>{
  db = openDb({path:':memory:'})
  db.exec("UPDATE gateway_settings SET input_price=1,output_price=2,cached_price=1")
  recordProbe(db,cfg,resolveChatConfig(db,cfg),'verified',2)
  warn.mockClear()
})
afterEach(()=>{vi.unstubAllGlobals();db.close()})

it('fails closed for originals, untrusted hosts, unknown retention, missing consent, restricted pages and extra bytes',async()=>{
  const transport = upstream()
  for (const patch of [{source:'original'},{format:'pptx'},{origin:'https://other.test'},{retentionHours:null},
    {retentionHours:3},{deleteSupported:false},{wholeDocument:false},{consented:false},{pages:[2]},
    {revision:'older'},{buffer:Buffer.from('original')}]) {
    expect((await trial(patch)).status).toBe('blocked')
  }
  expect(transport).not.toHaveBeenCalled()
  expect(warn).toHaveBeenCalled()
})

it.each([false,true])('compares two visible pages, image-only positions and text without enabling user uploads (text only %s)',async textOnly=>{
  const transport = upstream({textOnly})
  const result = await trial()
  expect(result).toMatchObject({status:textOnly?'text_only':'verified',deleted:true,retentionHours:1,
    file:{text:2,visual:textOnly?0:2,tokens:170},images:{text:2,visual:2,tokens:170}})
  expect(transport).toHaveBeenCalledTimes(4)
  expect(JSON.parse(db.prepare("SELECT units_json FROM model_calls WHERE source='document_pdf_trial'").pluck().get() as string))
    .toMatchObject({inputPages:2})
  expect(JSON.stringify(result)).not.toMatch(/fixture-key|file-abc|base64/)
  expect(documentCapabilities(db,cfg,resolveChatConfig(db,cfg)).scopedPdf).toBe(false)
})

it('disables subsequent trials when upstream failed and deletion is not acknowledged',async()=>{
  const transport = upstream({fail:true,omitDeletion:true})
  expect((await trial()).status).toBe('delete_unconfirmed')
  expect(warn).toHaveBeenCalledWith('delete_unconfirmed')
  expect((await trial()).status).toBe('blocked')
  expect(transport).toHaveBeenCalledTimes(4)
  expect(db.prepare("SELECT count(*) FROM model_calls WHERE source='document_file_upload'").pluck().get()).toBe(1)
})


it('keeps the trial closed when price or file support is unverified',async()=>{
  const transport = upstream()
  cfg.scopedFileInput = false
  try { expect((await trial()).status).toBe('blocked') } finally { cfg.scopedFileInput = true }
  db.exec("UPDATE gateway_settings SET input_price=NULL")
  expect((await trial()).status).toBe('blocked')
  expect(transport).not.toHaveBeenCalled()
})
