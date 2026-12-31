import { beforeEach, afterEach, describe, it, expect } from 'vitest'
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

let app:FastifyInstance,db:DB,dir:string
let tokens:Record<string,string>,ids:Record<string,string>
async function request(user:string,method:'GET'|'POST'|'PATCH'|'DELETE',url:string,payload?:unknown){
 return app.inject({method,url,headers:{authorization:`Bearer ${tokens[user]}`},payload:payload as never})
}
async function create(){return (await request('a','POST','/api/v1/projects',{name:'接口项目',goal:'完成接口建设和联调'})).json().data}
beforeEach(async()=>{
 dir=mkdtempSync(join(tmpdir(),'echo-projects-'));db=openDb({path:':memory:'});ensureOrgScope(db)
 ids={};tokens={};
 for(const name of ['a','b','c','outsider','orgadmin'])ids[name]=(await createUser(db,{username:name,password:'password-123',role:name==='orgadmin'?'admin':'member'})).id
 app=buildApp({db,cfg:testConfig({storageDir:dir}),serveWeb:false})
 for(const name of Object.keys(ids))tokens[name]=(await app.inject({method:'POST',url:'/api/v1/auth/login',payload:{username:name,password:'password-123',deviceId:`project-${name}`}})).json().data.accessToken
})
afterEach(async()=>{await app.close();db.close();rmSync(dir,{recursive:true,force:true})})

async function setup() {
  const p=await create(), base='/api/v1/projects/'+p.id
  for(const username of ['b','c']) await request('a','POST',base+'/members',{ username,role:'collaborator' })
  const message=await request('a','POST',base+'/conversation',{ clientRequestId:randomUUID(),text:'两份材料齐后汇总评审简报' })
  const {id, revision}=message.json().data
  const payload={ clientRequestId:randomUUID(), sources:[{id,revision}], tasks:[
    { id:'product', title:'整理矩阵',assigneeId:ids.b, reviewerId:ids.a, sourceMessageIds:[id] },
    { id:'tech', title:'技术方案',assigneeId:ids.c, reviewerId:ids.a, sourceMessageIds:[id] },
    { id:'brief', title:'汇总简报',executor:'echo', assigneeId:ids.a, reviewerId:ids.c,
      sourceMessageIds:[id],dependencyIds:['product','tech'] },
  ] }
  const batch=await request('a','POST',base+'/assignments',payload)
  expect(batch.statusCode,batch.body).toBe(200)
  const [product,tech,brief]=batch.json().data.tasks.map((v:{id:string})=>v.id)
  const snapshot=async(actor='a')=>(await request(actor,'GET',base)).json().data
  const task=async(key:string,actor='a')=>(await snapshot(actor)).tasks.find((v:{id:string})=>v.id===key)
  const path=(id:string)=>base+'/tasks/'+id
  return {base, product, tech, brief, task, snapshot, path}
}

async function submit(user:string,path:string,revision:number,title:string) {
  const boundary=randomUUID()
  const payload=[['clientRequestId',randomUUID()],['expectedRevision',revision],['note','仅审核可见']]
    .map(([key,value])=>`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`).join('')+
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${title}.txt"\r\nContent-Type: text/plain\r\n\r\n${title} 评审材料。\r\n--${boundary}--\r\n`
  const response=await app.inject({method:'POST',url:path+'/deliveries',
    headers:{authorization:`Bearer ${tokens[user]}`,'content-type':'multipart/form-data; boundary='+boundary},payload:Buffer.from(payload)})
  expect(response.statusCode,response.body).toBe(200)
  return response.json().data
}
async function transition(user:string,path:string,prior:{revision:number;delivery:{id:string}},action:'accepted'|'returned'|'publish'){
  const response=await request(user,'POST',path+'/deliveries/'+prior.delivery.id+(action==='publish'?'/publish':'/reviews'),
    { expectedRevision:prior.revision,clientRequestId:randomUUID(),...(action!=='publish' && {decision:action,note:'核对竞品对比'}) })
  expect(response.statusCode,response.body).toBe(200)
  return response.json().data
}

describe('coordinated team execution',()=>{
 it('requires both published inputs, admits one session and traces review revisions to the original chat',async()=>{
  const {base,product,tech,brief,task,snapshot,path}=await setup()
  const target=path(brief), requestId=randomUUID(),deviceId=randomUUID(), sessionId=randomUUID()
  const auth={ expectedRevision:1,deviceId,clientRequestId:requestId }
  const claim={ expectedRevision:1,sessionId,deviceId,grantId:requestId }
  expect((await request('b','POST',target+'/grant',auth)).statusCode).toBe(403)
  expect((await request('a','POST',target+'/grant',auth)).statusCode).toBe(200)
  expect((await request('a','POST',target+'/grant',auth)).json().data.id).toBe(requestId)
  expect((await task(brief,'b')).executionGrant).toBeUndefined()
  expect((await request('a','POST',target+'/claim',claim)).statusCode).toBe(409)
  expect((await request('b','POST',target+'/claim',{ expectedRevision:1 })).statusCode).toBe(403)
  const docs=await Promise.all([submit('b',path(product),1,'matrix'),submit('c',path(tech),1,'tech')])
  for(const [index,key] of [product,tech].entries()){
    const accepted=await transition('a',path(key),docs[index],'accepted')
    expect((await request('a','POST',target+'/claim',claim)).statusCode).toBe(409)
    await transition('a',path(key),accepted,'publish')
    await drain(app.deps)
  }
  expect((await task(brief)).dependencyIssue).toBeUndefined()
  expect((await request('a','POST',target+'/claim',{...claim,deviceId:randomUUID()})).statusCode).toBe(409)
  const attempts=await Promise.all([claim,{...claim,sessionId:randomUUID()}].map(c=>request('a','POST',target+'/claim',c)))
  expect(attempts.map(r=>r.statusCode).sort()).toEqual([200,409])
  const winner=attempts[0].statusCode===200?sessionId:(db.prepare('SELECT session_id AS id FROM project_execution_claims WHERE task_id=?').get(brief) as {id:string}).id
  const run={ taskId:brief, sessionId:winner, runId:randomUUID(), status:'running' }
  expect((await request('a','POST',base+'/runs',{...run,sessionId:randomUUID()})).statusCode).toBe(409)
  expect((await request('a','POST',base+'/runs',run)).statusCode).toBe(200)
  expect((await request('a','POST',base+'/runs',{...run,runId:randomUUID()})).statusCode).toBe(409)
  expect((await request('a','PATCH',target,{expectedRevision:3,status:'accepted'})).statusCode).toBe(409)
  expect((await request('a','POST',base+'/runs',{...run,status:'completed'})).statusCode).toBe(200)
  expect(await task(brief)).toMatchObject({revision:4,status:'review'})
  const v1=await submit('a',target,4,'draft-one')
  expect((await task(brief,'b')).delivery).toBeUndefined()
  const returned=await transition('c',target,v1,'returned')
  const v2=await submit('a',target,returned.revision,'draft-two')
  const ok=await transition('c',target,v2,'accepted')
  expect((await snapshot('b')).assets).toHaveLength(2)
  await transition('a',target,ok,'publish')
  await drain(app.deps)
  const latest=await task(brief)
  expect(latest.deliveries.map((d:{status:string})=>d.status)).toEqual(['published','returned'])
  expect(latest.publishedDocument.title).toBe('draft-two.txt')
  const shared=await snapshot('b')
  expect(shared.assets).toHaveLength(3)
  expect(JSON.stringify(shared.tasks.filter((t:{id:string})=>t.id===brief))).not.toMatch(/draft-one|仅审核可见|核对竞品对比/)
  const chat=(await request('b','GET',base+'/conversation')).json().data
  expect(JSON.stringify(chat)).toContain('draft-two.txt')
  expect(JSON.stringify(chat)).not.toContain('draft-one')
  const events=(await request('b','GET',base+'/events?after=0')).json().data
  expect(events.events.some((e:{kind:string})=>e.kind==='delivery_published')).toBe(true)
  expect((await request('b','GET',base+'/events?after='+events.cursor)).json().data.events).toEqual([])
  expect((await request('outsider','GET',base+'/events')).statusCode).toBe(404)
 },20000)

 it('invalidates old approvals on edits, cancellation, expiry and demotion',async()=>{
  const {base,brief,task,path,snapshot}=await setup()
  const target=path(brief),url=target+'/grant'
  const grant={expectedRevision:1,deviceId:randomUUID(),clientRequestId:randomUUID()}
  expect((await request('a','POST',url,grant)).statusCode).toBe(200)
  expect((await request('a','DELETE',url,{grantId:grant.clientRequestId})).json().data.revoked).toBe(true)
  expect((await task(brief)).executionGrant).toBeUndefined()
  expect((await request('a','POST',url,grant)).statusCode).toBe(200)
  db.prepare('UPDATE project_execution_grants SET expires_at=0 WHERE task_id=?').run(brief)
  expect((await task(brief)).executionGrant).toBeUndefined()
  expect((await request('a','POST',url,grant)).statusCode).toBe(200)
  const edit=await request('a','PATCH',target,{expectedRevision:1,assigneeId:ids.b})
  expect(edit.json().data).toMatchObject({revision:2,updated:true,assigneeId:ids.b})
  expect((await task(brief)).executionGrant).toBeUndefined()
  expect((await request('b','POST',url,{...grant,expectedRevision:2})).statusCode).toBe(200)
  expect((await request('a','PATCH',base+'/members/'+ids.b,{role:'viewer',expectedRevision:(await snapshot()).revision})).statusCode).toBe(200)
  expect((await task(brief,'b')).executionGrant).toBeUndefined()
  expect((await request('b','POST',url,{...grant,expectedRevision:2})).statusCode).toBe(403)
 })
 it('resumes the original session after a failed run, but rejects other sessions and stale results',async()=>{
  const {base,path,product,task}=await setup()
  const url=path(product), sessionId=randomUUID()
  const run={runId:randomUUID(),taskId:product,sessionId,status:'running'}
  expect((await request('b','POST',url+'/claim',{expectedRevision:1,sessionId})).statusCode).toBe(200)
  expect((await request('b','POST',base+'/runs',run)).statusCode).toBe(200)
  expect((await request('b','POST',base+'/runs',{...run,status:'failed'})).statusCode).toBe(200)
  expect((await request('b','POST',base+'/runs',{...run,runId:randomUUID(),sessionId:randomUUID()})).statusCode).toBe(409)
  const resumed={...run,runId:randomUUID()}
  expect((await request('b','POST',base+'/runs',resumed)).statusCode).toBe(200)
  db.prepare('UPDATE project_execution_claims SET expires_at=0 WHERE task_id=?').run(product)
  const revision=(await task(product)).revision
  expect((await request('b','POST',url+'/claim',{expectedRevision:revision,sessionId:randomUUID()})).statusCode).toBe(200)
  expect((await request('b','POST',base+'/runs',{...resumed,status:'completed'})).statusCode).toBe(200)
  expect(await task(product)).toMatchObject({revision:revision+1,status:'in_progress',executionBusy:true})
 })

 it('recovers an acknowledged manual claim once, without renewing the lease or exposing it to teammates',async()=>{
  const {base,path,product,task,snapshot}=await setup()
  const url=path(product)+'/claim',sessionId=randomUUID(),body={sessionId,expectedRevision:1}
  expect((await request('b','POST',url,body)).statusCode).toBe(200)
  const active=(await task(product,'b')).activeExecution
  expect(active).toEqual({sessionId,actorId:ids.b,expiresAt:expect.any(Number)})
  expect((await task(product,'a')).activeExecution).toBeUndefined()
  const cursor=(await request('b','GET',base+'/events')).json().data.cursor
  expect((await request('b','POST',url,body)).statusCode).toBe(200)
  expect(await task(product,'b')).toMatchObject({activeExecution:active,executionBusy:true,revision:2})
  expect((await request('b','GET',base+'/events?after='+cursor)).json().data.events).toHaveLength(0)
  for(const patch of [{sessionId:randomUUID()},{expectedRevision:2},{deviceId:randomUUID(),grantId:randomUUID()}]){
   expect((await request('b','POST',url,{...body,...patch})).statusCode).toBe(409)
  }
  const runId=randomUUID()
  expect((await request('b','POST',base+'/runs',{runId,taskId:product,sessionId,status:'running'})).statusCode).toBe(200)
  expect((await task(product,'b')).activeExecution).toMatchObject({sessionId,actorId:ids.b,runId})
  expect((await request('b','POST',url,body)).statusCode).toBe(409)
  db.prepare('UPDATE project_execution_claims SET expires_at=0 WHERE task_id=?').run(product)
  expect((await task(product,'b')).activeExecution).toBeUndefined()
  expect((await snapshot('b')).runs[0]).toMatchObject({id:runId,status:'running',executionExpired:true})
  const next={expectedRevision:3,sessionId:randomUUID()}
  expect((await request('b','POST',url,next)).statusCode).toBe(200)
  db.prepare('UPDATE project_execution_claims SET expires_at=0 WHERE task_id=?').run(product)
  expect((await request('b','POST',url,next)).statusCode).toBe(409)
 })

 it('withholds local workspace paths from shared reports, including legacy history',async()=>{
  const {base,product,path,snapshot}=await setup()
  const sessionId=randomUUID(),runId=randomUUID()
  const row={taskId:product,sessionId,runId,status:'running'}
  expect((await request('b','POST',path(product)+'/claim',{sessionId,expectedRevision:1})).statusCode).toBe(200)
  expect((await request('b','POST',base+'/runs',row)).statusCode).toBe(200)
  const keep='https://example.org/Users/jane/run?next=/home/x  ./Users/demo.js ../home/a.ts  const ratio = total / n; const example = "C:/";'
  const summary=[keep,'已生成 [内部初稿.docx](/Users/employee/My Files/secret.docx)，待审核。',
    '文件位于 /home/employee/private.txt，未送审。', '附件 `C:\\Users\\employee\\Office Files\\secret.pptx`',
    '截图 file:///private/var/folders/employee/secret.png', '路径 ~/Documents/employee.md',
    '示例 const result = 4 / 2; (./tmp/report.csv)'].join('\n')
  const response=await request('b','POST',base+'/runs',{...row,status:'completed',summary})
  expect(response.statusCode,response.body).toBe(200)
  const stored=db.prepare('SELECT summary FROM project_runs WHERE id=?').pluck().get(runId)
  expect(stored).not.toMatch(/employee|secret|内部初稿/)
  expect(stored).toContain(keep)
  expect(stored).toContain('示例 const result = 4 / 2; (./tmp/report.csv)')
  expect(stored).toContain('待审核')
  db.prepare('UPDATE project_runs SET summary=? WHERE id=?').run(summary,runId)
  expect((await snapshot('c')).runs[0].summary).toBe(stored)
  expect((await snapshot('b')).runs[0].summary).toBe(stored)
 })

 it('refuses public uploads of task drafts from a legacy client that lacks private review',async()=>{
  const {base,product,task,snapshot}=await setup()
  const {sourceMessageId}=await task(product,'b')
  const boundary=randomUUID()
  const fields={sourceMessageId,clientRequestId:`output:asset_${randomUUID()}:${sourceMessageId}`}
  const payload=Object.entries(fields).map(([key,value])=>
    `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`).join('')+
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="draft.txt"\r\nContent-Type: text/plain\r\n\r\nprivate draft\r\n--${boundary}--\r\n`
  const response=await app.inject({method:'POST',url:base+'/assets',
    headers:{authorization:`Bearer ${tokens.b}`,'content-type':'multipart/form-data; boundary='+boundary},payload:Buffer.from(payload)})
  expect(response.statusCode,response.body).toBe(409)
  expect(response.body).toContain('送审')
  expect((await snapshot('c')).assets).toHaveLength(0)
  expect((await request('c','GET',base+'/conversation')).body).not.toContain('draft.txt')
 })

 it('allows claiming an unassigned item without allowing unrelated edits',async()=>{
  const {path,product}=await setup()
  const url=path(product)
  expect((await request('a','PATCH',url,{expectedRevision:1,assigneeId:null})).statusCode).toBe(200)
  expect((await request('c','PATCH',url,{expectedRevision:2,assigneeId:ids.c,title:'修改内容'})).statusCode).toBe(403)
  expect((await request('c','PATCH',url,{expectedRevision:2,assigneeId:ids.c})).statusCode).toBe(200)
  expect((await request('b','PATCH',url,{expectedRevision:3,assigneeId:ids.b})).statusCode).toBe(403)
 })

})
