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
  dir = mkdtempSync(join(tmpdir(),'echo-task-files-'))
  db = openDb({path:':memory:'})
  ensureOrgScope(db)
  app = buildApp({db,cfg:testConfig({storageDir:dir}),serveWeb:false})
  for (const username of ['owner','member','reader']) {
    const account = {username,password:randomUUID()}
    ids[username] = (await createUser(db,{...account,role:'member'})).id
    tokens[username] = (await app.inject({method:'POST',url:'/api/v1/auth/login',
      payload:{...account,deviceId:'desktop-'+username}})).json().data.accessToken
  }
  projectId = (await request('owner','POST','/api/v1/projects',{name:'群文件任务'})).json().data.id
  base = '/api/v1/projects/'+projectId
  for (const [username,role] of [['member','collaborator'],['reader','viewer']]) {
    expect((await request('owner','POST',base+'/members',{username,role})).statusCode).toBe(200)
  }
})
afterEach(async () => { await app.close(); db.close(); rmSync(dir,{recursive:true,force:true}) })

async function draft(user='member') {
  const files = ['UNSELECTED','REPORT_INPUT'].map(text => ({
    name:'报告.txt',mime:'text/plain',base64:Buffer.from(text).toString('base64')
  }))
  const result = await request(user,'POST',base+'/conversation',{clientRequestId:randomUUID(),text:'生成报告',files})
  expect(result.statusCode,result.body).toBe(200)
  const message = result.json().data
  const {id,revision} = message
  const ref = {messageId:id,revision,fileId:message.files[1].id}
  const task = {id:'report',title:'生成报告',executor:'echo',sourceMessageIds:[id],assigneeId:ids[user],chatFileInputs:[ref]}
  const body = {clientRequestId:randomUUID(),mode:'single',sources:[{id,revision}],tasks:[task]}
  return {ref,body,task,message}
}

async function setup() {
  const data = await draft()
  const created = await request('member','POST',base+'/assignments',data.body)
  expect(created.statusCode,created.body).toBe(200)
  const taskId = created.json().data.tasks[0].id
  const path = base+'/tasks/'+taskId
  const claim = {sessionId:randomUUID(),expectedRevision:1,chatFileInputs:[data.ref]}
  const run = {taskId,sessionId:claim.sessionId,runId:randomUUID(),status:'running'}
  const file = path+'/chat-files/'+data.ref.fileId
  const download = {sessionId:claim.sessionId,expectedRevision:2,messageId:data.ref.messageId,revision:data.ref.revision}
  return {...data,taskId,path,claim,run,file,download}
}

it('requires a matching author, selected source version and single self-assigned Echo task', async () => {
  const {body,task,ref} = await draft()
  const other = await draft()
  for (const patch of [
    {executor:'human'},{assigneeId:ids.owner},{chatFileInputs:[ref,ref]},
    {chatFileInputs:[other.ref]},{chatFileInputs:[{...ref,fileId:other.ref.fileId}]},
    {chatFileInputs:[{...ref,revision:2}]},{chatFileInputs:[{...ref,path:'/not-accepted'}]}
  ]) {
    expect((await request('member','POST',base+'/assignments',{...body,tasks:[{...task,...patch}]})).statusCode).toBeGreaterThanOrEqual(400)
  }
  expect((await request('owner','POST',base+'/assignments',{...body,tasks:[{...task,assigneeId:ids.owner}]})).statusCode).toBe(403)
  expect((await request('member','POST',base+'/assignments',{...body,mode:'batch'})).statusCode).toBe(400)
  expect((await snapshot()).tasks).toHaveLength(0)
})

it('keeps the exact selection separate from documents and sends bytes only once to the current claim', async () => {
  const {taskId,body,ref,message,path,claim,run,file,download} = await setup()
  expect((await request('member','GET','/api/v1/projects/capabilities')).json().data.projectTaskChatFiles).toBe(true)
  expect((await snapshot()).tasks[0]).toMatchObject({chatFileInputs:[{...ref,name:'报告.txt',mime:'text/plain',size:12}],inputResources:[]})
  expect((await snapshot()).assets).toEqual([])
  for (const clientRequestId of [body.clientRequestId,randomUUID()]) {
    const replay = await request('member','POST',base+'/assignments',{...body,clientRequestId})
    expect(replay.json().data.tasks).toEqual([{id:taskId,itemId:'report'}])
  }
  expect((await snapshot()).tasks).toHaveLength(1)
  expect((await request('member','POST',file,download)).statusCode).toBe(409)
  expect((await request('member','POST',path+'/claim',{sessionId:claim.sessionId,expectedRevision:1})).statusCode).toBe(409)
  expect((await request('owner','PATCH',path,{expectedRevision:1,assigneeId:ids.owner})).statusCode).toBe(409)
  expect((await request('member','POST',path+'/claim',claim)).statusCode).toBe(200)
  expect((await request('member','POST',base+'/runs',run)).statusCode).toBe(409)
  for (const actor of ['reader','owner']) expect((await request(actor,'POST',file,download)).statusCode).toBe(403)
  for (const patch of [{expectedRevision:1},{sessionId:randomUUID()},{messageId:randomUUID()},{revision:2}]) {
    expect((await request('member','POST',file,{...download,...patch})).statusCode).toBe(409)
  }
  expect((await request('member','POST',path+'/chat-files/'+message.files[0].id,download)).statusCode).toBe(409)
  const data = await request('member','POST',file,download)
  expect(data.statusCode,data.body).toBe(200)
  expect(data.rawPayload.toString()).toBe('REPORT_INPUT')
  expect(data.headers['cache-control']).toContain('no-store')
  expect((await request('member','POST',file,download)).statusCode).toBe(409)
  expect((await request('member','POST',base+'/runs',run)).statusCode).toBe(200)
  expect((await request('member','POST',file,download)).statusCode).toBe(409)
})

it.each(['edit','withdraw','leave','role','expire'])('invalidates a pending launch after %s', async change => {
  const {message,path,claim,run,file,download,taskId} = await setup()
  expect((await request('member','POST',path+'/claim',claim)).statusCode).toBe(200)
  if (change === 'withdraw') {
    expect((await request('member','DELETE',base+'/conversation/'+message.id+'?expectedRevision=1')).statusCode).toBe(200)
  } else if (change === 'edit') {
    expect((await request('member','PATCH',base+'/conversation/'+message.id,{expectedRevision:1,text:'不执行了'})).statusCode).toBe(200)
  } else if (change === 'leave') {
    db.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(projectId,ids.member)
  } else if (change === 'role') {
    db.prepare("UPDATE project_members SET role='viewer' WHERE project_id=? AND user_id=?").run(projectId,ids.member)
    db.prepare("UPDATE project_members SET role='collaborator' WHERE project_id=? AND user_id=?").run(projectId,ids.member)
  } else db.prepare('UPDATE project_execution_claims SET expires_at=0 WHERE task_id=?').run(taskId)
  expect((await request('member','POST',file,download)).statusCode).toBeGreaterThanOrEqual(400)
  expect((await request('member','POST',base+'/runs',run)).statusCode).toBeGreaterThanOrEqual(400)
  const current = await snapshot()
  expect(current.runs).toHaveLength(0)
  if (change !== 'expire') expect(JSON.stringify(current)).not.toContain('报告.txt')
})

it('rechecks the exact source even after successful download and before admission', async () => {
  const {message,path,claim,run,file,download} = await setup()
  expect((await request('member','POST',path+'/claim',claim)).statusCode).toBe(200)
  expect((await request('member','POST',file,download)).statusCode).toBe(200)
  expect((await request('member','DELETE',base+'/conversation/'+message.id+'?expectedRevision=1')).statusCode).toBe(200)
  expect((await request('member','POST',base+'/runs',run)).statusCode).toBeGreaterThanOrEqual(400)
  expect((await snapshot()).runs).toHaveLength(0)
})

it('requires the original manifest, live device and revision for a single automatic start', async () => {
  const {path,claim,ref,taskId} = await setup()
  const deviceId=randomUUID(), clientRequestId=randomUUID()
  const approval={deviceId,clientRequestId,expectedRevision:1}
  expect((await request('member','POST',path+'/grant',approval)).statusCode).toBe(409)
  const granted=await request('member','POST',path+'/grant',{...approval,chatFileInputs:[ref]})
  expect(granted.statusCode,granted.body).toBe(200)
  const input={...claim,deviceId,grantId:clientRequestId}
  expect((await request('member','POST',path+'/claim',{...input,deviceId:randomUUID()})).statusCode).toBe(409)
  db.prepare('UPDATE project_execution_grants SET expires_at=0 WHERE task_id=?').run(taskId)
  expect((await request('member','POST',path+'/claim',input)).statusCode).toBe(409)
  expect((await snapshot()).runs).toHaveLength(0)
})
