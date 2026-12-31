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
