import { beforeEach, afterEach, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { testConfig } from '../src/config.js'
import { createUser } from '../src/dao/users.js'
import { openDb, type DB } from '../src/db/index.js'
import { ensureOrgScope } from '../src/server.js'

let app:FastifyInstance, db:DB, dir:string, base:string, projectId:string
const tokens:Record<string,string> = {}, ids:Record<string,string> = {}
function request(user:string, method:'GET'|'POST'|'PATCH'|'DELETE', path:string, payload?:unknown) {
  return app.inject({ method, url:path, headers:{authorization:'Bearer '+tokens[user]}, payload:payload as never })
}
const snapshot = async (user='owner') => (await request(user,'GET',base)).json().data
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(),'echo-chat-library-'))
  db = openDb({path:':memory:'})
  ensureOrgScope(db)
  app = buildApp({db,cfg:testConfig({storageDir:dir}),serveWeb:false})
  for (const username of ['owner','member','reader']) {
    const account = {username,password:randomUUID()}
    ids[username] = (await createUser(db,{...account,role:'member'})).id
    tokens[username] = (await app.inject({method:'POST',url:'/api/v1/auth/login',
      payload:{...account,deviceId:'desktop-'+username}})).json().data.accessToken
  }
  projectId = (await request('owner','POST','/api/v1/projects',{name:'群文件清单'})).json().data.id
  base = '/api/v1/projects/'+projectId
  for (const [username,role] of [['member','collaborator'],['reader','viewer']]) {
    expect((await request('owner','POST',base+'/members',{username,role})).statusCode).toBe(200)
  }
})
afterEach(async () => { await app.close(); db.close(); rmSync(dir,{recursive:true,force:true}) })

const text = (name: string) => ({name,mime:'text/plain',base64:Buffer.from('仅随群消息传输').toString('base64')})
const png = {name:'截图.png',mime:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='}
async function send(user='member', files=[text('报告.txt')], extra={}) {
  const r=await request(user,'POST',base+'/conversation',{clientRequestId:randomUUID(),text:'请查收',files,...extra})
  expect(r.statusCode,r.body).toBe(200)
  return r.json().data
}
async function list(user='member', query='') {
  const r=await request(user,'GET',base+'/chat-files'+query)
  expect(r.statusCode,r.body).toBe(200)
  return r.json().data
}

it('lists metadata in stable message/file order, filtering before counting and paging',async()=>{
  expect((await request('reader','GET','/api/v1/projects/capabilities')).json().data.projectChatFileList).toBe(true)
  expect((await snapshot()).projectChatFileList).toBe(true)
  const old = await send('owner',[text('old.txt')])
  const newer = await send('member',[png,text('报告.TXT')])
  const a=await list('member','?limit=1')
  expect(a).toEqual({total:3,nextCursor:expect.any(String),items:[{
    ...newer.files[0], messageId:newer.id,revision:1,sequence:newer.sequence,
    authorId:ids.member,authorName:newer.author.name,createdAt:newer.createdAt,canPromote:true
  }]})
  await send('owner',[text('later.txt')])
  const b=await list('member','?limit=2&cursor='+encodeURIComponent(a.nextCursor))
  expect(b).toEqual({total:4,items:[expect.objectContaining({...newer.files[1],canPromote:true}),expect.objectContaining({...old.files[0],canPromote:false})]})
  expect(await list('reader','?type=image')).toEqual({total:1,items:[expect.objectContaining({...newer.files[0],canPromote:false})]})
  expect((await list('owner','?q=txt&type=document&memberId='+ids.member)).total).toBe(1)
  expect((await list('owner','?q='+encodeURIComponent(newer.author.name)+'&memberId='+ids.member)).total).toBe(2)
  expect((await request('reader','GET',base+'/chat-files?cursor=invalid')).statusCode).toBe(400)
  expect((await snapshot()).assets).toEqual([])
})

it('filters hidden messages before pagination and revokes links on withdrawal or membership loss',async()=>{
  const old=await send()
  const guarded=await send('member',[text('敏感.txt')])
  db.prepare('UPDATE project_chat_messages SET document_guards_json=? WHERE id=?').run(JSON.stringify([randomUUID()]),guarded.id)
  const linked=await send('member',[text('关联.txt')])
  db.prepare('UPDATE project_chat_messages SET message_guards_json=? WHERE id=?').run(JSON.stringify([[old.id,2]]),linked.id)
  expect(await list('reader','?limit=1')).toEqual({total:1,items:[expect.objectContaining(old.files[0])]})
  expect(await list('member','?q='+encodeURIComponent('敏感'))).toEqual({total:0,items:[]})
  const other=(await request('member','POST','/api/v1/projects',{name:'另一个项目'})).json().data.id
  expect((await request('member','GET','/api/v1/projects/'+other+'/chat-files')).json().data).toEqual({total:0,items:[]})
  await request('member','DELETE',base+'/conversation/'+old.id+'?expectedRevision=1')
  expect(await list()).toEqual({total:0,items:[]})
  db.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(projectId,ids.reader)
  expect((await request('reader','GET',base+'/chat-files')).statusCode).toBe(404)
})

function promotion(message: {id:string;revision:number;files:Array<{id:string}>}) {
  const fileId=message.files[0].id
  const path=base+'/chat-files/'+fileId+'/promote'
  const body={messageId:message.id,revision:message.revision,clientRequestId:randomUUID()}
  const run=(extra={},user='member')=>request(user,'POST',path,{...body,...extra})
  return {path,body,run,fileId}
}

it('promotes once across clients and keeps an independent document when the source is withdrawn',async()=>{
  const m=await send()
  const {run,fileId}=promotion(m)
  const responses=await Promise.all([run(),run({clientRequestId:randomUUID()})])
  for(const r of responses)expect(r.statusCode,r.body).toBe(200)
  const receipt=responses[0].json().data
  expect(receipt).toMatchObject({version:1,status:'pending',docId:expect.any(String),familyId:expect.any(String)})
  expect(responses.map(r=>r.json().data.reused).sort()).toEqual([false,true])
  expect(responses[1].json().data.docId).toBe(receipt.docId)
  expect((await run()).json().data).toEqual({...receipt,reused:true})
  expect((await run({name:'重命名.txt'})).statusCode).toBe(409)
  expect(db.prepare('SELECT COUNT(*) FROM ingest_jobs').pluck().get()).toBe(1)
  expect(db.prepare('SELECT COUNT(*) FROM project_chat_messages').pluck().get()).toBe(1)
  const snap=await snapshot('reader')
  expect(snap.projectChatFilePromotion).toBe(true)
  expect(snap.assets).toEqual([expect.objectContaining({id:receipt.docId,chatSource:{messageId:m.id,fileId,revision:1}})])
  expect((await list('reader')).items[0]).toMatchObject({id:fileId,canPromote:false,promoted:{docId:receipt.docId,version:1}})
  expect((await request('member','DELETE',base+'/conversation/'+m.id+'?expectedRevision=1')).statusCode).toBe(200)
  expect(await list()).toEqual({items:[],total:0})
  expect((await run()).statusCode).toBeGreaterThanOrEqual(400)
  const doc=(await snapshot()).assets[0]
  expect(doc.id).toBe(receipt.docId)
  expect(doc.chatSource).toBeUndefined()
  const key=db.prepare('SELECT storage_key FROM documents WHERE id=?').pluck().get(doc.id) as string
  expect((await app.deps.storage.get(key)).toString()).toBe('仅随群消息传输')
})

it('requires the writable sender and exact project, source, version and file type',async()=>{
  const m=await send(), other=await send()
  const {run,path,body}=promotion(m)
  expect((await run({},'owner')).statusCode).toBe(403)
  expect((await run({},'reader')).statusCode).toBe(403)
  expect((await run({messageId:other.id})).statusCode).toBeGreaterThanOrEqual(400)
  expect((await run({revision:2})).statusCode).toBe(409)
  for(const bad of [{url:'https://example.org'},{name:'../escape.txt'},{name:'reload.gif'}]){
    expect((await run(bad)).statusCode).toBe(400)
  }
  const foreign=(await request('member','POST','/api/v1/projects',{name:'同名其他项目'})).json().data.id
  expect((await request('member','POST',path.replace(projectId,foreign),body)).statusCode).toBeGreaterThanOrEqual(400)
  app.deps.cfg.maxUploadBytes=1
  expect((await run()).statusCode).toBe(413)
  expect((await snapshot()).assets).toHaveLength(0)
})

it('resolves a name collision only by explicit rename, and does not resurrect a deleted document on replay',async()=>{
  const first=promotion(await send()), second=promotion(await send())
  const doc=(await first.run()).json().data
  expect((await second.run()).statusCode).toBe(409)
  expect((await second.run({name:'新报告.txt'})).statusCode).toBe(200)
  db.prepare("UPDATE documents SET status='archived' WHERE id=?").run(doc.docId)
  expect((await first.run()).statusCode).toBe(409)
  expect((await list()).items[1].promoted.removed).toBe(true)
  expect((await snapshot()).assets).toHaveLength(1)
  const replaced=(await first.run({clientRequestId:randomUUID()})).json().data
  expect(replaced.docId).not.toBe(doc.docId)
  expect((await first.run()).statusCode).toBe(409)
  expect((await snapshot()).assets).toHaveLength(2)
})

it.each(['withdraw','revoke'])('discards staged bytes if authority changes before commit (%s)',async change=>{
  const m=await send()
  const {run}=promotion(m)
  const storage=app.deps.storage
  const put=storage.put.bind(storage)
  let key=''
  storage.put=async(...args)=>{
    key=await put(...args)
    if(change==='withdraw') await request('member','DELETE',base+'/conversation/'+m.id+'?expectedRevision=1')
    else db.prepare("UPDATE project_members SET role='viewer' WHERE user_id=?").run(ids.member)
    return key
  }
  expect((await run()).statusCode).toBeGreaterThanOrEqual(400)
  expect(key).not.toBe('')
  await expect(storage.get(key)).rejects.toMatchObject({code:'ENOENT'})
  expect((await snapshot()).assets).toHaveLength(0)
  expect(db.prepare('SELECT count(*) FROM ingest_jobs').pluck().get()).toBe(0)
})

it('retries a failed index without a new version, even with no source message',async()=>{
  const m=await send('member',[png])
  const {run}=promotion(m)
  const saved=await run()
  expect(saved.statusCode,saved.body).toBe(200)
  const id=saved.json().data.docId
  db.prepare("UPDATE documents SET status='failed',fail_reason='测试失败' WHERE id=?").run(id)
  db.prepare("UPDATE ingest_jobs SET state='failed' WHERE doc_id=?").run(id)
  expect((await run()).json().data).toMatchObject({reused:true,status:'failed',docId:id})
  await request('member','DELETE',base+'/conversation/'+m.id+'?expectedRevision=1')
  expect((await snapshot('reader')).assets[0].canReindex).not.toBe(true)
  expect((await snapshot('member')).assets[0].canReindex).toBe(true)
  const retry=(user='member',version=1)=>request(user,'POST',base+'/assets/'+id+'/reindex',{version})
  expect((await retry('reader')).statusCode).toBe(403)
  expect((await retry('member',2)).statusCode).toBe(409)
  expect((await retry()).json().data).toMatchObject({docId:id,status:'pending'})
  expect((await retry()).statusCode).toBe(409)
  expect(db.prepare('SELECT count(*) FROM ingest_jobs').pluck().get()).toBe(1)
  expect((await snapshot()).assets).toEqual([expect.objectContaining({id,status:'pending',version:1})])
})

it('hides inaccessible target links, and disables conversion without disabling file sharing',async()=>{
  const m=await send()
  const {run}=promotion(m)
  app.deps.cfg.projectChatFilePromotion=false
  expect((await run()).statusCode).toBe(409)
  expect((await list()).items[0].canPromote).toBe(false)
  app.deps.cfg.projectChatFilePromotion=true
  const saved=await run()
  expect(saved.statusCode,saved.body).toBe(200)
  db.prepare("UPDATE documents SET sensitivity=2 WHERE id=?").run(saved.json().data.docId)
  db.prepare("UPDATE users SET clearance=0 WHERE id=?").run(ids.member)
  const file=(await list()).items[0]
  expect(file.promoted).toBeUndefined()
  expect(file.canPromote).toBe(false)
  expect((await run({clientRequestId:randomUUID()})).statusCode).toBe(403)
  expect((await snapshot('member')).assets).toHaveLength(0)
})
