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
import { drain } from '../src/kb/ingest/worker.js'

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

it('does not renew an expired or revoked file grant by replaying an old request',async()=>{
  const {path,ref,taskId}=await setup()
  const grant=()=>({expectedRevision:1,deviceId:randomUUID(),clientRequestId:randomUUID(),chatFileInputs:[ref]})
  const expired=grant(),cancelled=grant(),url=path+'/grant'
  const first=await request('member','POST',url,expired)
  expect(first.statusCode,first.body).toBe(200)
  expect((await request('member','POST',url,expired)).json().data).toEqual(first.json().data)
  db.prepare('UPDATE project_execution_grants SET expires_at=0 WHERE task_id=?').run(taskId)
  expect((await request('member','POST',url,expired)).statusCode).toBe(409)
  expect((await request('member','POST',url,cancelled)).statusCode).toBe(200)
  expect((await request('member','DELETE',url,{grantId:cancelled.clientRequestId})).json().data.revoked).toBe(true)
  for(const old of [cancelled,expired]) expect((await request('member','POST',url,old)).statusCode).toBe(409)
  expect((await snapshot('member')).tasks[0].executionGrant).toBeUndefined()
  expect((await request('member','POST',url,grant())).statusCode).toBe(200)
})

interface Receipt { text:string; replyTo:string; references:{kind:string;id:string}[]; attachments:unknown[] }
async function receipts(source:string) {
  const page = (await request('reader','GET',base+'/conversation')).json().data
  return (page.messages as Receipt[]).filter(row => row.replyTo === source)
}

it.each(['completed','failed','cancelled'])('posts a single real execution receipt at each stage, including %s', async status => {
  const {message,path,claim,run,file,download,taskId} = await setup()
  const auth = {expectedRevision:1,deviceId:randomUUID(),clientRequestId:randomUUID(),chatFileInputs:claim.chatFileInputs}
  for (let i=0;i<2;i++) expect((await request('member','POST',path+'/grant',auth)).statusCode).toBe(200)
  expect((await snapshot()).runs).toEqual([])
  expect((await receipts(message.id)).map(row=>row.text)).toEqual(['已创建工作项','已授权一次，等待指定设备上线并核对任务输入。'])
  expect((await request('member','POST',path+'/claim',{...claim,deviceId:auth.deviceId,grantId:auth.clientRequestId})).statusCode).toBe(200)
  expect((await request('member','POST',file,download)).statusCode).toBe(200)
  for (const state of ['running','running',status,status]) {
    const response=await request('member','POST',base+'/runs',{...run,status:state,summary:'PRIVATE_RUN'})
    expect(response.statusCode,response.body).toBe(200)
  }
  const replies = await receipts(message.id)
  expect(replies.map(row=>row.text)).toEqual(['已创建工作项','已授权一次，等待指定设备上线并核对任务输入。','工作项已接手',
    '正在执行，已接收 1 份群附件。',status==='completed'?'执行完成，请提交具体成果送审。':
    status==='failed'?'执行失败，请核对执行记录后重试。':'执行已取消，如需继续请重新启动。'])
  for (const row of replies) expect(row).toMatchObject({references:[{kind:'task',id:taskId}],attachments:[]})
  expect(JSON.stringify(replies)).not.toMatch(/PRIVATE_RUN|REPORT_INPUT|报告.txt/)
  expect((await snapshot()).assets).toEqual([])
})

it('reports cancelled standby once without claiming the device', async () => {
  const {message,path,claim} = await setup()
  const auth = {expectedRevision:1,deviceId:randomUUID(),clientRequestId:randomUUID(),chatFileInputs:claim.chatFileInputs}
  expect((await request('member','POST',path+'/grant',auth)).statusCode).toBe(200)
  for (let i=0;i<2;i++) expect((await request('member','DELETE',path+'/grant',{grantId:auth.clientRequestId})).statusCode).toBe(200)
  expect((await receipts(message.id)).map(row=>row.text)).toEqual(['已创建工作项','已授权一次，等待指定设备上线并核对任务输入。','已取消自动启动，可手动执行或重新授权。'])
  expect((await snapshot()).runs).toEqual([])
})

async function submit(path:string,expectedRevision:number) {
  const boundary=randomUUID()
  const payload=Object.entries({clientRequestId:randomUUID(),expectedRevision,note:'PRIVATE_SUBMIT'})
    .map(([key,value])=>`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`).join('')+
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="draft.txt"\r\nContent-Type: text/plain\r\n\r\nREPORT_BODY\r\n--${boundary}--\r\n`
  const response=await app.inject({method:'POST',url:path+'/deliveries',
    headers:{authorization:'Bearer '+tokens.member,'content-type':'multipart/form-data; boundary='+boundary},payload:Buffer.from(payload)})
  expect(response.statusCode,response.body).toBe(200)
  return response.json().data
}

it('links only review status and version to the original request, never draft names or comments', async () => {
  const {message,path} = await setup()
  let expectedRevision=1
  for (const decision of ['returned','accepted']) {
    const prior=await submit(path,expectedRevision)
    const review={clientRequestId:randomUUID(),expectedRevision:prior.revision,decision,note:'PRIVATE_NOTE'}
    for(let i=0;i<2;i++) {
      const result=await request('owner','POST',path+'/deliveries/'+prior.delivery.id+'/reviews',review)
      expect(result.statusCode,result.body).toBe(200)
      expectedRevision=result.json().data.revision
    }
  }
  const replies=await receipts(message.id)
  expect(replies.map(row=>row.text)).toEqual(['已创建工作项','成果 v1 已提交，等待验收。','成果 v1 已退回，请修改后重新提交。',
    '成果 v2 已提交，等待验收。','成果 v2 已验收，尚未发布。'])
  expect(JSON.stringify(replies)).not.toMatch(/draft.txt|PRIVATE_|REPORT_BODY/)
  expect((await snapshot()).assets).toEqual([])
})

it('independently disables new file tasks, grants, claims, downloads and starts while retaining task history',async()=>{
  const {path,run,claim,download,file,taskId,ref} = await setup()
  const other=await draft()
  const post=(path:string,input:unknown)=>request('member','POST',path,input)
  app.deps.cfg.projectTaskChatFiles=false
  expect((await request('member','GET','/api/v1/projects/capabilities')).json().data.projectTaskChatFiles).toBeUndefined()
  const previous=await snapshot()
  expect(previous.projectTaskChatFiles).toBeUndefined()
  expect(previous.tasks[0]).toMatchObject({id:taskId,chatFileInputs:[ref]})
  expect((await post(base+'/assignments',other.body)).statusCode).toBe(409)
  expect((await post(path+'/grant',{expectedRevision:1,deviceId:randomUUID(),clientRequestId:randomUUID(),chatFileInputs:[ref]})).statusCode).toBe(409)
  expect((await post(path+'/claim',claim)).statusCode).toBe(409)
  app.deps.cfg.projectTaskChatFiles=true
  expect((await post(path+'/claim',claim)).statusCode).toBe(200)
  app.deps.cfg.projectTaskChatFiles=false
  expect((await post(file,download)).statusCode).toBe(409)
  app.deps.cfg.projectTaskChatFiles=true
  expect((await post(file,download)).statusCode).toBe(200)
  app.deps.cfg.projectTaskChatFiles=false
  expect((await post(base+'/runs',run)).statusCode).toBe(409)
  expect((await snapshot()).runs).toHaveLength(0)
})

it('hides stale task names and rejects references after a source permission is revoked',async()=>{
  const {message,taskId}=await setup()
  const reference={kind:'task',id:taskId}
  const history=async()=>(await request('reader','GET',base+'/conversation')).json().data.historyRevision
  const before=await history()
  expect((await receipts(message.id))[0].references).toMatchObject([reference])
  db.prepare("UPDATE project_members SET role='viewer' WHERE project_id=? AND user_id=?").run(projectId,ids.member)
  expect(await history()).not.toEqual(before)
  expect((await snapshot()).tasks).toEqual([])
  expect((await receipts(message.id))[0].references).toEqual([])
  const reply=await request('owner','POST',base+'/conversation',{clientRequestId:randomUUID(),text:'旧任务',references:[reference]})
  expect(reply.statusCode).toBe(403)
})

it('creates one report, runs once on reconnect and makes only the explicitly published version available',async()=>{
  const {ref,body,message}=await draft()
  expect((await snapshot()).runs).toEqual([])
  expect((await snapshot()).tasks).toEqual([])
  const post=(path:string,input:unknown)=>request('member','POST',path,input)
  const [a,b]=await Promise.all([post(base+'/assignments',body),post(base+'/assignments',{...body,clientRequestId:randomUUID()})])
  expect(a.json().data.tasks).toEqual(b.json().data.tasks)
  const taskId=a.json().data.tasks[0].id, path=base+'/tasks/'+taskId
  const grant={deviceId:randomUUID(),clientRequestId:randomUUID(),expectedRevision:1,chatFileInputs:[ref]}
  expect((await post(path+'/grant',grant)).statusCode).toBe(200)
  const offline=await snapshot('member')
  expect(offline.tasks).toHaveLength(1)
  expect(offline.tasks[0]).toMatchObject({status:'pending',executionGrant:{id:grant.clientRequestId}})
  expect(offline.runs).toEqual([])
  const sessionId=randomUUID()
  const claim={sessionId,expectedRevision:1,deviceId:grant.deviceId,grantId:grant.clientRequestId,chatFileInputs:[ref]}
  expect((await post(path+'/claim',claim)).statusCode).toBe(200)
  expect((await post(path+'/claim',claim)).statusCode).toBe(200)
  for(const patch of [{deviceId:randomUUID()},{grantId:randomUUID()},{deviceId:undefined,grantId:undefined},
    {chatFileInputs:[{...ref,revision:ref.revision+1}]}]){
    expect((await post(path+'/claim',{...claim,...patch})).statusCode).toBe(409)
  }
  expect((await post(path+'/claim',{...claim,sessionId:randomUUID()})).statusCode).toBe(409)
  const file=await post(path+'/chat-files/'+ref.fileId,{sessionId,expectedRevision:2,messageId:message.id,revision:ref.revision})
  expect(file.rawPayload.toString()).toBe('REPORT_INPUT')
  const run={sessionId,taskId,runId:randomUUID()}
  for(const status of ['running','running','completed','completed']) {
    expect((await post(base+'/runs',{...run,status})).statusCode).toBe(200)
  }
  const finished=await snapshot('member')
  expect(finished.runs).toHaveLength(1)
  expect(finished.tasks[0].deliveryStatus).toBeUndefined()
  const draftFile=await submit(path,finished.tasks[0].revision)
  const delivery=path+'/deliveries/'+draftFile.delivery.id
  expect((await request('reader','GET',delivery+'/file')).statusCode).toBe(404)
  expect((await snapshot('reader')).assets).toEqual([])
  expect((await post(delivery+'/publish',{expectedRevision:draftFile.revision,clientRequestId:randomUUID()})).statusCode).toBe(409)
  const approval=await request('owner','POST',delivery+'/reviews',{
    expectedRevision:draftFile.revision,clientRequestId:randomUUID(),decision:'accepted'})
  expect(approval.statusCode,approval.body).toBe(200)
  expect((await request('reader','GET',delivery+'/file')).statusCode).toBe(404)
  expect((await snapshot('reader')).assets).toEqual([])
  expect(JSON.stringify(await receipts(message.id))).not.toMatch(/draft.txt|REPORT_BODY|PRIVATE_SUBMIT/)
  const publish={expectedRevision:approval.json().data.revision,clientRequestId:randomUUID()}
  const releases=await Promise.all([post(delivery+'/publish',publish),post(delivery+'/publish',publish)])
  expect(releases[0].statusCode,releases[0].body).toBe(200)
  expect(releases[0].json().data).toEqual(releases[1].json().data)
  await drain(app.deps)
  expect((await snapshot('reader')).assets).toHaveLength(1)
  expect((await request('reader','GET',delivery+'/file')).body).toBe('REPORT_BODY')
  const published=(await receipts(message.id)).filter(row=>row.attachments.length)
  expect(published).toHaveLength(1)
  expect(published[0].references).toMatchObject([{kind:'task',id:taskId},{kind:'document',id:releases[0].json().data.delivery.documentId}])
},30000)

// The answer is inserted as the server worker would persist it. No real model or quota required.
function echoReply(source: {id:string;revision:number}, text='本次到场率 90%，后续安排已确认。') {
  const id=randomUUID()
  db.prepare(`INSERT INTO project_chat_messages(id,project_id,author_kind,author_id,author_name,text,
    reply_to,root_id,message_guards_json,created_at) VALUES (?,?,'echo','echo','Echo',?,?,?,?,?)`)
    .run(id,projectId,text,source.id,source.id,JSON.stringify([[source.id,source.revision]]),Date.now())
  return {id,revision:1,text}
}

async function replyDraft(selection:number[],user='member'){
  const {message}=await draft(user)
  const source=echoReply(message)
  const files=selection.map(n=>({fileId:message.files[n].id,messageId:message.id,revision:message.revision}))
  const payload={
    mode:'single',clientRequestId:randomUUID(),sources:[{id:source.id,revision:source.revision}],
    tasks:[{id:'report',title:'活动复盘',description:'制作一页 Word',executor:'echo',assigneeId:ids.member,
      sourceMessageIds:[source.id],...(files.length?{chatFileInputs:files}:{})}]
  }
  return {source,files,payload,message}
}

it.each([[],[0],[1],[0,1]].map(selected=>({selected})))('authorizes exactly the selected direct parent files $selected while preserving summary and editable requirements',async({selected})=>{
  const {source,files,payload}=await replyDraft(selected)
  const url=base+'/assignments'
  const created=await request('member','POST',url,payload)
  expect(created.statusCode,created.body).toBe(200)
  const taskId=created.json().data.tasks[0].id
  expect((await request('member','POST',url,payload)).json().data).toEqual(created.json().data)
  const snap=await snapshot('member')
  expect(snap.projectTaskReplyFiles).toBe(true)
  expect(snap.tasks).toHaveLength(1)
  expect(snap.tasks[0]).toMatchObject({id:taskId,sourceMessageId:source.id,sourceText:source.text,description:'制作一页 Word'})
  expect(snap.tasks[0].chatFileInputs??[]).toMatchObject(files)
  expect(snap.tasks[0].assignmentSources).toBeUndefined()
  const path=base+'/tasks/'+taskId,sessionId=randomUUID()
  const claim=await request('member','POST',path+'/claim',{sessionId,expectedRevision:1,...(files.length?{chatFileInputs:files}:{})})
  expect(claim.statusCode,claim.body).toBe(200)
  for(const file of files){
    const r=await request('member','POST',path+'/chat-files/'+file.fileId,{sessionId,expectedRevision:2,messageId:file.messageId,revision:file.revision})
    expect(r.statusCode,r.body).toBe(200)
  }
  const run=await request('member','POST',base+'/runs',{runId:randomUUID(),taskId,sessionId,status:'running'})
  expect(run.statusCode,run.body).toBe(200)
  expect((await receipts(source.id)).at(-1)?.references[0]?.id).toBe(taskId)
})

it('forbids borrowing files from another sender, a sibling, a nested reply, or a modified source',async()=>{
  const {payload,source,files,message}=await replyDraft([1])
  const post=(draft:unknown)=>request('member','POST',base+'/assignments',draft)
  const other=await replyDraft([1],'owner')
  expect((await post(other.payload)).statusCode).toBe(403)
  const peer=await replyDraft([1])
  const item=payload.tasks[0]
  for(const invalid of [peer.files,[{...files[0],revision:2}],[{...files[0],fileId:peer.files[0].fileId}]]){
    expect((await post({...payload,tasks:[{...item,chatFileInputs:invalid}]})).statusCode).toBe(409)
  }
  const nested=echoReply(source)
  expect((await post({...payload,sources:[{id:nested.id,revision:1}],tasks:[{...item,sourceMessageIds:[nested.id]}]})).statusCode).toBeGreaterThanOrEqual(400)
  expect((await post({...payload,sources:[{id:source.id,revision:2}]})).statusCode).toBe(409)
  await request('member','PATCH',base+'/conversation/'+message.id,{expectedRevision:1,text:'已更改'})
  expect((await post(payload)).statusCode).toBeGreaterThanOrEqual(400)
  expect((await snapshot()).tasks).toEqual([])
})

it.each(['summary','parent','parent-access'])('rechecks %s when the file is claimed and when the run is admitted',async change=>{
  const {payload,source,files,message}=await replyDraft([1])
  const created=await request('member','POST',base+'/assignments',payload)
  expect(created.statusCode,created.body).toBe(200)
  const taskId=created.json().data.tasks[0].id
  const path=base+'/tasks/'+taskId,sessionId=randomUUID()
  const claim=await request('member','POST',path+'/claim',{sessionId,expectedRevision:1,chatFileInputs:files})
  expect(claim.statusCode,claim.body).toBe(200)
  const url=path+'/chat-files/'+files[0].fileId,body={sessionId,expectedRevision:2,messageId:message.id,revision:1}
  if(change!=='parent-access')expect((await request('member','POST',url,body)).statusCode).toBe(200)
  if(change==='parent-access')db.prepare('UPDATE project_chat_messages SET document_guards_json=? WHERE id=?').run(JSON.stringify([randomUUID()]),message.id)
  else db.prepare('UPDATE project_chat_messages SET revision=revision+1 WHERE id=?').run(change==='parent'?message.id:source.id)
  expect((await request('member','POST',url,body)).statusCode).toBeGreaterThanOrEqual(400)
  expect((await request('member','POST',base+'/runs',{runId:randomUUID(),sessionId,taskId,status:'running'})).statusCode).toBeGreaterThanOrEqual(400)
  expect((await snapshot()).tasks).toEqual([])
  expect((await receipts(source.id))[0]?.references??[]).toHaveLength(0)
})

it('turns off reply authorizations independently from direct file tasks',async()=>{
  const {payload,files}=await replyDraft([1])
  const r=await request('member','POST',base+'/assignments',payload)
  expect(r.statusCode,r.body).toBe(200)
  const path=base+'/tasks/'+r.json().data.tasks[0].id
  app.deps.cfg.projectTaskReplyFiles=false
  expect((await snapshot()).projectTaskReplyFiles).not.toBe(true)
  expect((await request('member','POST',base+'/assignments',payload)).statusCode).toBe(409)
  expect((await request('member','POST',path+'/claim',{expectedRevision:1,sessionId:randomUUID(),chatFileInputs:files})).statusCode).toBe(409)
  const direct=await draft()
  expect((await request('member','POST',base+'/assignments',direct.body)).statusCode).toBe(200)
})
