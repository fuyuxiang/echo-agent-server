import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { testConfig } from '../src/config.js'
import { openDb, type DB } from '../src/db/index.js'
import { createUser } from '../src/dao/users.js'
import { drain } from '../src/kb/ingest/worker.js'
import { ensureOrgScope } from '../src/server.js'
import { hasDeliveries, publishedDelivery } from '../src/projects/deliveries.js'

let app: FastifyInstance, db: DB, dir: string, projectId: string, base: string, taskId: string, sourceId: string, path: string
const tokens: Record<string,string> = {}, users: Record<string,string> = {}
const password = 'password-123'
const command = (expectedRevision:number) => ({ clientRequestId:randomUUID(),expectedRevision })
const headers = (user:string) => ({authorization:`Bearer ${tokens[user]}`})
const post = (user:string,url:string,payload:object) => app.inject({method:'POST',url,headers:headers(user),payload})
const get = (user:string,url:string) => app.inject({method:'GET',url,headers:headers(user)})
const snapshot = async (user:string) => (await get(user,base)).json().data
const upload = (user:string, url:string, fields:Record<string,unknown>, data='# 研发方案\n\n可用性验证。', title='draft.md') => {
  const boundary = 'echo-review-test'
  const prefix = Object.entries(fields).map(([name,value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('')
  const file = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${title}"\r\nContent-Type: text/plain\r\n\r\n${data}\r\n--${boundary}--\r\n`
  return app.inject({method:'POST',url,headers:{...headers(user),'content-type':`multipart/form-data; boundary=${boundary}`},
    payload:Buffer.from(prefix+file)})
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(),'echo-deliveries-'))
  db = openDb({path:':memory:'})
  ensureOrgScope(db)
  for (const username of ['admin','author','reviewer','viewer']) {
    users[username] = (await createUser(db,{username,password,role:'member'})).id
  }
  app = buildApp({db,cfg:testConfig({storageDir:dir}),serveWeb:false})
  for (const username of Object.keys(users)) {
    tokens[username] = (await app.inject({method:'POST',url:'/api/v1/auth/login',payload:{
      username,password,deviceId:'test-'+username
    }})).json().data.accessToken
  }
  projectId = (await post('admin','/api/v1/projects',{name:'研发评审'})).json().data.id
  base = '/api/v1/projects/'+projectId
  for (const username of ['author','reviewer','viewer']) {
    expect((await post('admin',base+'/members',{username,role:username === 'viewer' ? 'viewer' : 'collaborator'})).statusCode).toBe(200)
  }
  const source = (await post('admin',base+'/conversation',{clientRequestId:randomUUID(),text:'请完成技术评估'})).json().data
  sourceId = source.id
  const result = await post('admin',base+'/assignments',{clientRequestId:randomUUID(),sources:[{id:sourceId,revision:source.revision}],
    tasks:[{id:'one',title:'技术评估',assigneeId:users.author,reviewerId:users.reviewer,sourceMessageIds:[sourceId]}]})
  expect(result.statusCode,result.body).toBe(200)
  taskId = result.json().data.tasks[0].id
  path = `${base}/tasks/${taskId}/deliveries`
})
afterEach(async () => {
  vi.restoreAllMocks()
  await app.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
})

describe('project delivery review', () => {
  it('isolates drafts and feedback, versions changes and posts exactly one guarded publication',async () => {
    const initial = { ...command(1),note:'作者私密说明' }
    expect((await upload('reviewer',path,initial)).statusCode).toBe(403)
    const uploaded = await upload('author',path,initial)
    expect(uploaded.statusCode,uploaded.body).toBe(200)
    const {delivery:v1} = uploaded.json().data
    expect(v1).toMatchObject({version:1,status:'submitted',reviewerId:users.reviewer})
    expect(hasDeliveries(db,projectId,taskId)).toBe(true)
    expect((await upload('author',path,initial)).json().data.delivery.id).toBe(v1.id)
    expect((await upload('author',path,initial,'不同内容')).statusCode).toBe(409)
    const first = path+'/'+v1.id
    for (const user of ['admin','viewer']) {
      const current = await snapshot(user)
      expect(current.tasks[0]).toMatchObject({deliveryStatus:'submitted',status:'review'})
      expect(current.tasks[0].delivery).toBeUndefined()
      expect(JSON.stringify(current)).not.toMatch(/draft.md|作者私密说明/)
      expect((await get(user,first+'/file')).statusCode).toBe(404)
    }
    expect(db.prepare('SELECT count(*) FROM documents').pluck().get()).toBe(0)
    const draft = await get('reviewer',first+'/file')
    expect(draft.body).toContain('可用性验证')
    expect(draft.headers['cache-control']).toContain('no-store')
    expect((await post('admin',first+'/reviews',{...command(2),decision:'accepted'})).statusCode).toBe(403)
    expect((await post('author',first+'/publish',command(2))).statusCode).toBe(409)
    expect((await post('reviewer',first+'/reviews',{...command(2),decision:'returned'})).statusCode).toBe(400)
    const correction = {...command(2),decision:'returned',note:'私密退回原因'}
    expect((await post('reviewer',first+'/reviews',correction)).json().data.revision).toBe(3)
    expect((await post('reviewer',first+'/reviews',correction)).json().data.revision).toBe(3)
    expect(JSON.stringify(await snapshot('admin'))).not.toContain(correction.note)
    expect((await snapshot('author')).tasks[0].delivery.reviewNote).toBe(correction.note)
    const newer = (await upload('author',path,command(3),'改进版本')).json().data.delivery
    expect(newer.version).toBe(2)
    expect((await snapshot('reviewer')).tasks[0].deliveries.map((file:{id:string}) => file.id)).toEqual([newer.id,v1.id])
    const second = path+'/'+newer.id
    const accept = {...command(4),decision:'accepted',note:'审核人私密说明'}
    expect((await post('reviewer',first+'/reviews',accept)).statusCode).toBe(409)
    expect((await post('reviewer',second+'/reviews',accept)).json().data.revision).toBe(5)
    expect((await snapshot('viewer')).assets).toEqual([])
    expect((await upload('author',path,command(5))).statusCode).toBe(409)
    expect((await post('admin',second+'/publish',command(5))).statusCode).toBe(403)
    const publish = command(5)
    const [one,two] = await Promise.all([post('author',second+'/publish',publish),post('author',second+'/publish',publish)])
    expect(one.statusCode,one.body).toBe(200)
    expect(one.json().data).toEqual(two.json().data)
    const {documentId} = one.json().data.delivery
    expect(publishedDelivery(db,projectId,taskId)).toBeUndefined()
    const publicView = await snapshot('viewer')
    expect(publicView.assets).toHaveLength(1)
    expect(publicView.tasks[0].deliveries).toHaveLength(1)
    expect(JSON.stringify(publicView)).not.toMatch(/私密|private_key|private\/project/)
    expect((await get('viewer',second+'/file')).body).toBe('改进版本')
    expect((await get('viewer',first+'/file')).statusCode).toBe(404)
    const messages = (await get('viewer',base+'/conversation')).json().data.messages
    const releases = messages.filter((m:{attachments:unknown[]}) => m.attachments.length)
    expect(releases).toHaveLength(1)
    expect(releases[0]).toMatchObject({id:one.json().data.delivery.messageId,replyTo:sourceId,references:[{kind:'task',id:taskId},{kind:'document',id:documentId}]})
    await drain(app.deps)
    expect(publishedDelivery(db,projectId,taskId)).toEqual({id:documentId,title:'draft.md',version:1})
  })

  it('accepts a current shared document without duplication and applies fallback reviewer permissions',async () => {
    const task = (await post('admin',base+'/tasks',{title:'常规任务',assigneeId:users.author})).json().data.id
    const endpoint = `${base}/tasks/${task}/deliveries`
    const documentId = (await upload('author',base+'/assets',{},'已有项目文件')).json().data.docId
    const input = { ...command(1),documentId }
    expect((await post('author',endpoint,input)).statusCode).toBe(409)
    await drain(app.deps)
    const response = await post('author',endpoint,input)
    expect(response.statusCode,response.body).toBe(200)
    const delivery = response.json().data.delivery
    const resource = endpoint+'/'+delivery.id
    expect(delivery).toMatchObject({reviewerId:null,documentId})
    expect((await get('admin',resource+'/file')).body).toBe('已有项目文件')
    const decision = { ...command(2),decision:'accepted' }
    expect((await post('reviewer',resource+'/reviews',decision)).statusCode).toBe(403)
    expect((await post('admin',resource+'/reviews',decision)).statusCode).toBe(200)
    const published = (await post('admin',resource+'/publish',command(3))).json().data.delivery
    expect(published.documentId).toBe(documentId)
    expect(published.messageId).toBeTruthy()
    expect((await snapshot('viewer')).assets).toHaveLength(1)
    expect(publishedDelivery(db,projectId,task)?.id).toBe(documentId)
    db.prepare("UPDATE documents SET status='archived' WHERE id=?").run(documentId)
    expect(publishedDelivery(db,projectId,task)).toBeUndefined()
    expect((await get('admin',resource+'/file')).statusCode).toBe(404)
  })

  it('checks project, live membership, document freshness, task version and exact bytes',async () => {
    const other = (await post('admin','/api/v1/projects',{name:'另一个项目'})).json().data.id
    const foreign = (await upload('admin',`/api/v1/projects/${other}/assets`,{})).json().data.docId
    await drain(app.deps)
    expect((await post('author',path,{...command(1),documentId:foreign})).statusCode).toBe(409)
    expect((await upload('author',path,command(2))).statusCode).toBe(409)
    expect((await upload('author',path,command(1),'','blank.txt')).statusCode).toBe(400)
    expect((await upload('author',path,command(1),'不支持格式','bad.xyz')).statusCode).toBe(415)
    expect(hasDeliveries(db,projectId,taskId)).toBe(false)
    const key = command(1)
    const [one,two] = await Promise.all([upload('author',path,key),upload('author',path,key)])
    expect(one.json().data).toEqual(two.json().data)
    const resource = path+'/'+one.json().data.delivery.id
    expect((await get('admin',resource.replace(projectId,other)+'/file')).statusCode).toBe(404)
    expect(db.prepare('SELECT count(*) FROM project_deliveries').pluck().get()).toBe(1)
    expect(db.prepare('SELECT private_key FROM project_deliveries').pluck().get()).toMatch(/^private\/project-deliveries\//)
    vi.spyOn(app.deps.storage,'get').mockResolvedValueOnce(Buffer.from('内容已改变'))
    expect((await post('reviewer',resource+'/reviews',{...command(2),decision:'accepted'})).statusCode).toBe(409)
    const read = app.deps.storage.get.bind(app.deps.storage)
    vi.spyOn(app.deps.storage,'get').mockImplementationOnce(async key => {
      const bytes = await read(key)
      db.prepare("UPDATE project_members SET role='viewer' WHERE user_id=? AND project_id=?").run(users.reviewer,projectId)
      return bytes
    })
    expect((await get('reviewer',resource+'/file')).statusCode).toBe(404)
    expect((await snapshot('reviewer')).tasks[0].delivery).toBeUndefined()
    expect((await post('reviewer',resource+'/reviews',{...command(2),decision:'accepted'})).statusCode).toBe(403)
  })

  it('rolls back publication and cleans the new object if permissions change during storage',async () => {
    const file = (await upload('author',path,command(1))).json().data.delivery
    const resource = path+'/'+file.id
    expect((await post('reviewer',resource+'/reviews',{...command(2),decision:'accepted'})).statusCode).toBe(200)
    const put = app.deps.storage.put.bind(app.deps.storage)
    const deleted = vi.spyOn(app.deps.storage,'delete')
    vi.spyOn(app.deps.storage,'put').mockImplementationOnce(async (...args) => {
      const key = await put(...args)
      db.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(projectId,users.reviewer)
      return key
    })
    expect((await post('reviewer',resource+'/publish',command(3))).statusCode).toBe(404)
    expect(deleted).toHaveBeenCalledWith(expect.stringMatching(/^published\/documents\//))
    expect(db.prepare('SELECT count(*) FROM documents').pluck().get()).toBe(0)
    const visible = await snapshot('author')
    expect(visible.assets).toHaveLength(0)
    expect(visible.tasks[0].delivery.status).toBe('accepted')
  })
})

it('preserves the HTML report bytes as inert text through submission and publication',async()=>{
  const html='<!doctype html><h1>项目评审简报</h1>'
  const draft=await upload('author',path,command(1),html,'brief.html')
  expect(draft.statusCode,draft.body).toBe(200)
  const target=path+'/'+draft.json().data.delivery.id
  const preview=await get('reviewer',target+'/file')
  expect(preview.body).toBe(html)
  expect(preview.headers['content-type']).toBe('application/octet-stream')
  expect((await post('reviewer',target+'/reviews',{...command(2),decision:'accepted'})).statusCode).toBe(200)
  const release=await post('author',target+'/publish',command(3))
  expect(release.statusCode,release.body).toBe(200)
  const id=release.json().data.delivery.documentId
  expect(db.prepare('SELECT source_type FROM documents WHERE id=?').pluck().get(id)).toBe('txt')
  expect((await get('viewer','/api/v1/docs/'+id+'/raw')).body).toBe(html)
})
