import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { createCanvas } from '@napi-rs/canvas'
import { buildApp } from '../../src/app.js'
import { testConfig } from '../../src/config.js'
import { openDb, type DB } from '../../src/db/index.js'
import { createUser } from '../../src/dao/users.js'
import { ensureOrgScope } from '../../src/server.js'
import { resolveChatConfig } from '../../src/models/chat-config.js'
import { recordProbe } from '../../src/models/document-capabilities.js'
import { fixtures } from './fixtures.js'

let app: FastifyInstance, db: DB, dir: string, path: string, headers: {authorization:string}
const inputs: any[] = []
const caption = vi.fn()
const image = (name: string, color = 'blue') => {
  const canvas = createCanvas(40,40)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = color
  ctx.fillRect(0,0,40,40)
  return {name,mime:'image/png',base64:canvas.toBuffer('image/png').toString('base64')}
}
function mockAnswer(content: any, mode = 'general', forged = false) {
  const observations = Array.isArray(content) ? content.filter((part:any,i:number) =>
    i > 0 && part.type === 'text').map((part: any) => {
      const {id,page} = JSON.parse(part.text)
      return {id,page:forged ? 999 : page,text:'图中实际42'}
    }) : undefined
  const value = { mode, answer:forged ? '伪造结论' : '建议复核', factQuestion:'决定是什么？', observations }
  return Response.json({choices:[{message:{content:JSON.stringify(value)}}], usage:{prompt_tokens:100,completion_tokens:30}})
}
function intercept(handle = (content: any) => mockAnswer(content)) {
  vi.stubGlobal('fetch',vi.fn(async (url:string, init:RequestInit) => {
    const body = JSON.parse(String(init.body))
    const content = body.messages.at(-1).content
    inputs.push({url,body,content})
    return handle(content)
  }))
}
function verify(count: number) {
  recordProbe(db,app.deps.cfg,resolveChatConfig(db,app.deps.cfg),'verified',count)
}
async function send(files = [image('截图.png')],text = '@echo 读图') {
  const settings = (await app.inject({url:path+'/settings',headers})).json().data
  const sent = await app.inject({method:'POST',url:path,headers,payload:{
    clientRequestId:randomUUID(),text,mentionIds:['echo'],files,
    echoRequest:{version:2,gatewayRevision:1,intent:'auto',coverage:'question',publicSearch:'off',documentMode:'auto',
      policyRevision:settings.revision,capabilityRevision:settings.documentCapabilities.revision,
      inputs:files.map((_,index)=>({source:'upload',index})),
      allowedTransfers:files.flatMap((_,index)=>[
        {index,recipient:'main',forms:['text','pageImage','embeddedImage']}
      ])}
  }})
  expect(sent.statusCode,sent.body).toBe(200)
  return sent.json().data.id as string
}
const answer = (id:string) => vi.waitFor(async () => {
  const messages = (await app.inject({url:path,headers})).json().data.messages
  const reply = messages.find((m:any) => m.replyTo === id && m.author.kind === 'echo')
  expect(reply).toBeDefined()
  return reply
}, {timeout:5000})

beforeEach(async ()=>{
  inputs.length = 0
  caption.mockClear()
  dir = mkdtempSync(join(tmpdir(),'echo-direct-test-'))
  db = openDb({path:':memory:'})
  ensureOrgScope(db)
  const user = await createUser(db,{ username:'admin', password:'test-password',role:'admin' })
  app = buildApp({db,cfg:testConfig({storageDir:dir,chatModel:'model',chatKey:'test-secret',chatBaseUrl:'https://upstream.example/v1',
    projectEchoAnalysis:true, documentPlanner:true, directDocumentVision:true}), serveWeb:false})
  await app.ready()
  app.deps.vlmClient = {configured:true,model:'aux',host:'aux.example',caption}
  headers = {authorization:'Bearer '+app.jwt.sign({sub:user.id,role:'admin',tv:1})}
  const p = await app.inject({method:'POST',url:'/api/v1/projects',headers,payload:{name:'项目'}})
  path = '/api/v1/projects/'+p.json().data.id+'/conversation'
  verify(2)
  intercept()
})
afterEach(async ()=>{
  await app.close()
  vi.unstubAllGlobals()
  db.close()
  rmSync(dir,{recursive:true,force:true})
})

it('sends image-only attachments once in selection order, keeping images out of mixed verification and storage',async()=>{
  intercept(content => mockAnswer(content,Array.isArray(content) ? 'mixed' : 'general'))
  const files = [image('图.png'),image('图.png','red')]
  const reply = await answer(await send(files))
  expect(inputs).toHaveLength(2)
  expect(inputs[0].url).toBe('https://upstream.example/v1/chat/completions')
  const parts = inputs[0].content
  expect(parts.map((p:any) => p.type)).toEqual(['text','text','image_url','text','image_url'])
  const tags = [parts[1],parts[3]].map(p => JSON.parse(p.text))
  expect(tags[0].id).not.toBe(tags[1].id)
  expect(tags[0]).toMatchObject({page:1,title:'附件 1 · 图.png'})
  expect(tags[1]).toMatchObject({page:1,title:'附件 2 · 图.png'})
  expect(parts[2].image_url.url).not.toBe(parts[4].image_url.url)
  expect(JSON.stringify(inputs[0].body)).not.toContain(dir)
  expect(inputs[1].content).toContain('图中实际42')
  expect(JSON.stringify(inputs[1])).not.toMatch(/base64|image_url/)
  expect(caption).not.toHaveBeenCalled()
  expect(reply.text).toContain('主模型已看图')
  expect(reply.references).toHaveLength(2)
  expect(reply.documentReceipts).toHaveLength(2)
  expect(reply.documentReceipts[0]).toMatchObject({revision:1,model:'model',title:'附件 1 · 图.png',
    textSent:false,textPages:[],images:[{form:'embeddedImage',page:1,prepared:true,sent:true,checked:true}]})
  expect(reply.documentReceipts[1].fileId).not.toEqual(reply.documentReceipts[0].fileId)
  expect(JSON.stringify(reply.documentReceipts)).not.toMatch(/图中实际42|base64|secret|bytes/)
  const ledger = db.prepare("SELECT user_id,units_json FROM model_calls WHERE source='project_conversation'").all() as any[]
  expect(ledger).toHaveLength(2)
  expect(ledger[0].user_id).toBeTruthy()
  expect(JSON.parse(ledger[0].units_json)).toMatchObject({inputImages:2})
  expect(db.serialize().includes(Buffer.from('data:image/'))).toBe(false)
})

it('never accepts a fabricated page as image evidence', async()=>{
  intercept(content => mockAnswer(content,'general',true))
  const reply = await answer(await send())
  expect(inputs).toHaveLength(1)
  expect(reply.text).toContain('未取得有效')
  expect(reply.text).not.toMatch(/已看图|伪造结论/)
  expect(reply.references).toEqual([])
  expect(reply.documentReceipts[0].images).toMatchObject([{prepared:true,sent:true,checked:false}])
  expect(reply.documentReceipts[0].gaps.join('')).toContain('回执')
})

it('batches single-image observations and labels the absence of a joint view', async()=>{
  verify(1)
  const reply = await answer(await send([image('a.png'),image('b.png','red')]))
  expect(inputs.map(({content})=>Array.isArray(content)?content.filter(p=>p.type==='image_url').length:0)).toEqual([1,1,0])
  expect(reply.text).toContain('未同时对照')
})

it('captures only the specified image-only PPTX page with no other slide text', async()=>{
  const {deck} = await fixtures()
  const reply = await answer(await send([{name:'汇报.pptx',mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    base64:deck.toString('base64')}], '@Echo 第3页的实际值'))
  expect(inputs).toHaveLength(1)
  expect(JSON.parse(inputs[0].content[1].text)).toMatchObject({page:3,form:'embeddedImage'})
  expect(JSON.stringify(inputs)).not.toMatch(/PRIVATE|目标 50|正文4/)
  expect(reply.text).toMatch(/主模型已看图.*第 3 页/)
  expect(caption).not.toHaveBeenCalled()
})

it('won’t retry an interrupted direct upload on a recovered job',async()=>{
  const id = await send()
  const job = db.prepare("SELECT id FROM project_chat_jobs WHERE source_message_id=?").pluck().get(id)
  db.prepare(`INSERT INTO model_calls(id,task_id,model,source,protocol,started_at,units_json)
    VALUES('old',?,'model','project_conversation','chat',?,'{"inputImages":1}')`).run(job,Date.now())
  const reply = await answer(id)
  expect(reply.text).toContain('未重复发送')
  expect(inputs).toHaveLength(0)
})

it('discards a delayed direct answer after withdrawal', async()=>{
  let release!: () => void
  const wait = new Promise<void>(done=>{release=done})
  intercept(async content=>{await wait; return mockAnswer(content)})
  const id = await send()
  await vi.waitFor(()=>expect(inputs).toHaveLength(1),{timeout:4000})
  const res = await app.inject({method:'DELETE',url:path+'/'+id+'?expectedRevision=1',headers})
  release()
  expect(res.statusCode).toBe(200)
  await vi.waitFor(()=>expect(db.prepare("SELECT COUNT(*) FROM project_chat_jobs WHERE status='running'").pluck().get()).toBe(0))
  expect(db.prepare("SELECT COUNT(*) FROM project_chat_messages WHERE author_kind='echo'").pluck().get()).toBe(0)
})

it('blocks oversized pixel dimensions before decoding or sending the image', async()=>{
  const file = image('oversize.png')
  const data = Buffer.from(file.base64,'base64')
  data.writeUInt32BE(100000,16)
  file.base64 = data.toString('base64')
  const reply = await answer(await send([file]))
  expect(reply.text).toContain('图片尺寸')
  expect(reply.documentReceipts[0].images).toMatchObject([{prepared:false,sent:false,checked:false}])
  expect(inputs).toHaveLength(0)
  expect(caption).not.toHaveBeenCalled()
})

it('pairs the scanned PDF page with its source label without sending original files',async()=>{
  const { scan } = await fixtures()
  const reply = await answer(await send([{name:'合同.pdf',mime:'application/pdf',base64:scan.toString('base64')}],
    '@Echo 读第1页的编号和位置'))
  expect(inputs).toHaveLength(1)
  expect(JSON.parse(inputs[0].content[1].text)).toMatchObject({page:1,form:'pageImage'})
  expect(reply.documentReceipts[0]).toMatchObject({requestedPages:[1],
    images:[{page:1,form:'pageImage',prepared:true,sent:true,checked:true}]})
  expect(inputs[0].content[2].image_url.url).toMatch(/^data:image\//)
  expect(JSON.stringify(inputs)).not.toMatch(/application\/pdf|JVBERi0/)
  expect(reply.text).toMatch(/主模型已看图.*第 1 页/)
})

it('stops a queued task before any image transfer after a capability change', async()=>{
  const id = await send()
  verify(1)
  await vi.waitFor(()=>expect(db.prepare('SELECT status FROM project_chat_jobs WHERE source_message_id=?').pluck().get(id))
    .toBe('cancelled'),{timeout:5000})
  expect(inputs).toHaveLength(0)
  expect(caption).not.toHaveBeenCalled()
})

it('enforces text-only transfers independently of the selected layout mode',async()=>{
  const {deck} = await fixtures()
  const settings = (await app.inject({url:path+'/settings',headers})).json().data
  const sent = await app.inject({method:'POST',url:path,headers,payload:{
    clientRequestId:randomUUID(),text:'@echo 全文布局',mentionIds:['echo'],
    files:[{name:'汇报.pptx',mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',base64:deck.toString('base64')}],
    echoRequest:{version:2,gatewayRevision:1,intent:'auto',coverage:'question',publicSearch:'off',documentMode:'layout',
      policyRevision:settings.revision,capabilityRevision:settings.documentCapabilities.revision,
      inputs:[{source:'upload',index:0}],allowedTransfers:[{index:0,recipient:'main',forms:['text']}]}
  }})
  const reply = await answer(sent.json().data.id)
  expect(reply.text).toContain('未请求图像识别')
  expect(reply.text).not.toMatch(/无法验证演示文稿结构|转换容器|已看图/)
  expect(caption).not.toHaveBeenCalled()
  expect(inputs).toHaveLength(1)
  expect(typeof inputs[0].content).toBe('string')
})

it('keeps chart cache and conflicting visual numbers separate instead of declaring agreement',async()=>{
  const {deck} = await fixtures()
  const {default:JSZip}=await import('jszip')
  const zip = await JSZip.loadAsync(deck)
  zip.file('ppt/slides/slide8.xml','<p:sld><p:spTree><c:chart r:id="graph"/><a:blip r:embed="image"/></p:spTree></p:sld>')
  zip.file('ppt/media/image8.png', Buffer.from(image('figure.png').base64,'base64'))
  intercept(content=>{
    const {id,page}=JSON.parse(content[1].text)
    const value={mode:'general',answer:'图表数字核对一致。',observations:[{id,page,text:'图上显示 42'}]}
    return Response.json({choices:[{message:{content:JSON.stringify(value)}}]})
  })
  const reply = await answer(await send([{name:'汇报.pptx',mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    base64:await zip.generateAsync({type:'base64'})}], '@echo 第8页的实际值'))
  expect(reply.text).toMatch(/图表缓存.*58\.2.*图像观察.*42.*差异/)
  expect(reply.text).not.toContain('核对一致')
})

it('keeps partial image evidence but rejects answers inferred from missing pages',async()=>{
  intercept(content=>{
    const {id,page}=JSON.parse(content[1].text)
    const value={mode:'general',answer:'两张已核对一致。',observations:[{id,page,text:'第一张可见 42'}]}
    return Response.json({choices:[{message:{content:JSON.stringify(value)}}]})
  })
  const reply = await answer(await send([image('a.png'),image('b.png','red')]))
  expect(reply.text).toMatch(/主模型已看图.*a.png/)
  expect(reply.text).toMatch(/未取得有效.*b.png/)
  expect(reply.text).not.toContain('核对一致')
  expect(reply.references).toHaveLength(1)
})

it('does not follow redirects on project vision or OCR calls',async()=>{
  const { usageContext, meteredFetch } = await import('../../src/gateway/usage.js')
  const redirects:string[] = []
  vi.stubGlobal('fetch',vi.fn(async (_url:string, init:RequestInit)=>{
    redirects.push(String(init.redirect))
    return Response.json({text:'ok'})
  }))
  await usageContext.run({db,cfg:app.deps.cfg,source:'project_conversation'},async()=>{
    for (const source of ['vision','ocr']) {
      const response = await meteredFetch('https://approved.example', {method:'POST'}, {source,units:{inputImages:1}})
      await response.json()
    }
  })
  expect(redirects).toEqual(['error','error'])
})

it('rejects a page number borrowed from another attachment even when the image ids are valid',async()=>{
  const {composeAnswer}=await import('../../src/projects/conversation-answer.js')
  intercept(content=>{
    const {id,page}=JSON.parse(content[1].text)
    const value={mode:'general',answer:'附件1第3页已核对。',observations:[{id,page,text:'编号 42'}]}
    return Response.json({choices:[{message:{content:JSON.stringify(value)}}]})
  })
  const reply=await composeAnswer(app.deps,{
    question:'核对编号',full:false,linked:false,modelId:null,signal:new AbortController().signal,
    check(){},notices:[],facts:async()=>[],
    documentRevision:(await app.inject({url:path+'/settings',headers})).json().data.documentCapabilities.revision,
    observations:[{fileId:'b',messageId:'m',title:'附件 2 · deck.pptx',page:3,text:'摘录'}],
    visuals:[{fileId:'a',messageId:'m',title:'附件 1 · a.png',id:'e1',page:1,form:'embeddedImage',
      receipt:{form:'embeddedImage',page:1,prepared:true,sent:false,checked:false},
      mime:'image/png',bytes:Buffer.from(image('a.png').base64,'base64')}]
  })
  expect(reply.text).toContain('回答引用了本轮未核对的材料')
  expect(reply.text).not.toContain('附件1第3页已核对')
})

it('keeps a material out of the reading receipt after its source becomes invisible',async()=>{
  const id = await send()
  expect((await answer(id)).documentReceipts[0].messageId).toBe(id)
  const res = await app.inject({method:'DELETE',url:path+'/'+id+'?expectedRevision=1',headers})
  expect(res.statusCode).toBe(200)
  expect(await answer(id)).not.toHaveProperty('documentReceipts')
})

it('distinguishes a prepared image from a request rejected by the gateway',async()=>{
  intercept(()=>new Response(null,{status:429}))
  const reply = await answer(await send())
  expect(reply.documentReceipts[0].images).toMatchObject([{prepared:true,sent:false,checked:false}])
  expect(reply.documentReceipts[0].gaps.join('')).toContain('限额')
  expect(caption).not.toHaveBeenCalled()
})

it.each([['unknown','尚未确认'],['unsupported','不支持识图'],['temporary','暂时无法']] as const)(
  'keeps the granted text path with explicit limits for %s models',async(status,reason)=>{
    const {deck} = await fixtures()
    const chat = resolveChatConfig(db,app.deps.cfg)
    if (status === 'unknown') db.exec('DELETE FROM document_model_probes')
    else recordProbe(db,app.deps.cfg,chat,status,0)
    const settings = (await app.inject({url:path+'/settings',headers})).json().data
    const sent = await app.inject({method:'POST',url:path,headers,payload:{
      clientRequestId:randomUUID(),text:'@Echo 看第1页图片和版式',mentionIds:['echo'],
      files:[{name:'汇报.pptx',mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',base64:deck.toString('base64')}],
      echoRequest:{version:2,gatewayRevision:1,intent:'auto',coverage:'question',publicSearch:'off',documentMode:'auto',
        policyRevision:settings.revision,capabilityRevision:settings.documentCapabilities.revision,
        inputs:[{source:'upload',index:0}],allowedTransfers:[{index:0,recipient:'main',forms:['text']}]}
    }})
    expect(sent.statusCode,sent.body).toBe(200)
    const reply = await answer(sent.json().data.id)
    expect(reply.text).toContain(reason)
    expect(reply.documentReceipts[0]).toMatchObject({requestedPages:[1],textPages:[1],textSent:true,images:[]})
    expect(reply.documentReceipts[0].gaps.join('')).toContain(reason)
    expect(inputs).toHaveLength(1)
    expect(typeof inputs[0].content).toBe('string')
    expect(caption).not.toHaveBeenCalled()
  })

it('does not turn embedded images into a claim that page layout has been checked', async()=>{
  const {deck} = await fixtures()
  intercept(content=>{
    const {id,page}=JSON.parse(content[1].text)
    return Response.json({choices:[{message:{content:JSON.stringify({
      mode:'general',answer:'已核对整页版式，没有遮挡。',observations:[{id,page,text:'数量 123'}]
    })}}]})
  })
  const reply = await answer(await send([{name:'汇报.pptx',mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    base64:deck.toString('base64')}], '@Echo 第3页有没有遮挡'))
  expect(reply.documentReceipts[0].images).toMatchObject([{page:3,form:'embeddedImage',checked:true}])
  expect(reply.text).not.toContain('没有遮挡')
  expect(reply.text).toContain('缺少已核对的整页图')
})
