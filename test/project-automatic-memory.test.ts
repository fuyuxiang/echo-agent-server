import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildApp } from '../src/app.js'
import { testConfig } from '../src/config.js'
import { openDb } from '../src/db/index.js'
import { createUser } from '../src/dao/users.js'
import { ensureOrgScope } from '../src/server.js'
import { callStructuredChat } from '../src/models/structured-chat.js'
import { AutomaticProjectMemory } from '../src/projects/automatic-memory.js'
import { usageContext } from '../src/gateway/usage.js'

vi.mock('../src/models/structured-chat.js', () => ({ callStructuredChat: vi.fn() }))
const chat = vi.mocked(callStructuredChat)
const db = openDb({ path: ':memory:' })
const dir = mkdtempSync(join(tmpdir(), 'echo-memory-'))
ensureOrgScope(db)
const app = buildApp({db, cfg: testConfig({storageDir:dir, chatModel:'test', chatKey:'test-key', projectChatModels:['other']}),serveWeb:false})
const worker = new AutomaticProjectMemory(app)
const tokens: Record<string,string> = {}
const users: Record<string,string> = {}
let id: string
function request(user:string, method:'POST'|'PATCH'|'DELETE'|'GET', path:string, payload?:unknown) {
  return app.inject({method,url:'/api/v1/projects'+path,headers:{authorization:'Bearer '+tokens[user]},payload:payload as never})
}
async function snapshot(projectId = id) {
  const res = await request('owner','GET','/'+projectId)
  expect(res.statusCode).toBe(200)
  return res.json().data
}
async function create() {
  return (await request('owner','POST','',{name:'交付 '+randomUUID()})).json().data.id as string
}
async function send(text:string, author='owner', project=id, clientRequestId=randomUUID()) {
  const message = await request(author,'POST','/'+project+'/conversation',{clientRequestId,text})
  expect(message.statusCode).toBe(200)
  return message.json().data.id as string
}
async function flush() {
  // A second worker represents a second server process. Both use DB leases.
  await vi.waitFor(() => {
    worker.wake()
    expect(db.prepare('SELECT 1 FROM project_memory_queue').get()).toBeUndefined()
  }, {interval:20, timeout:4000})
}
const fact = (quote:string) => ({
  action:'remember',targetId:null,kind:'constraint',topic:'单次查询上限',module:'订单',quote,basis:'confirmed'
})
const first = '客户确认订单单次查询上限为 500 条'
const second = '客户确认订单单次查询上限为 1000 条'
beforeAll(async()=>{
  for (const username of ['owner','colleague','other']) {
    users[username]=(await createUser(db,{username,password:'password-123',role:'member'})).id
    tokens[username]=(await app.inject({method:'POST',url:'/api/v1/auth/login',
      payload:{username,password:'password-123',deviceId:'memory-'+username}})).json().data.accessToken
  }
},30000)
beforeEach(async()=>{
  chat.mockReset().mockResolvedValue({actions:[]})
  id = await create()
  expect((await request('owner','POST','/'+id+'/members',{username:'colleague',role:'collaborator'})).statusCode).toBe(200)
})
afterAll(async()=> {
  await worker.stop()
  await app.close()
  db.close()
  rmSync(dir,{recursive:true,force:true})
})

it('isolates equal project names and honors the same member’s different project roles',async()=>{
  const sameName = () => request('owner','POST','',{name:'123'}).then(r=>r.json().data.id)
  const a = await sameName(), b = await sameName()
  for (const [project,role] of [[a,'viewer'],[b,'collaborator']]) {
    expect((await request('owner','POST','/'+project+'/members',{username:'colleague',role})).statusCode).toBe(200)
  }
  chat.mockImplementation(async (_db,_cfg,req)=>({actions:[fact(JSON.parse(req.user).text)]}))
  await send(first,'owner',a)
  await flush()
  expect((await request('colleague','POST','/'+a+'/conversation',{clientRequestId:randomUUID(),text:second})).statusCode).toBe(403)
  await send(second,'owner',b)
  await flush()
  expect(JSON.parse(chat.mock.calls.at(-1)![2].user).existing).toEqual([])
  for (const [project,content] of [[a,first],[b,second]]) {
    const response = await request('colleague','GET','/'+project)
    expect(response.json().data.automaticMemories).toMatchObject([{content}])
  }
})

it('learns in the background, scopes public evidence by project, keeps versions and supports retirement',async()=>{
  const contexts: unknown[]=[]
  chat.mockImplementation(async (_db,_cfg,req)=>{
    const sent=JSON.parse(req.user)
    contexts.push(usageContext.getStore()?.userId)
    const targetId=sent.existing[0]?.id
    return {actions:[{...fact(sent.text),action: !targetId ? 'remember' : sent.text === second ? 'update' : 'retire',targetId:targetId??null}]}
  })
  const key=randomUUID(), source=await send(first,'owner',id,key)
  expect(await send(first,'owner',id,key)).toBe(source)
  await flush()
  const state=await snapshot()
  expect(state.automaticMemories).toEqual([{id:expect.any(String),revision:1,kind:'constraint',status:'active',topic:'单次查询上限',module:'订单',content:first,sourceMessageId:source}])
  expect(state.decisions).toEqual([])
  expect((await request('colleague','GET','/'+id)).json().data.automaticMemories).toEqual(state.automaticMemories)
  expect((await request('other','GET','/'+id)).statusCode).not.toBe(200)
  expect((await snapshot(await create())).automaticMemories).toEqual([])
  const newer=await send(second)
  await flush()
  expect((await snapshot()).automaticMemories).toEqual([{...state.automaticMemories[0],sourceMessageId:newer,revision:2,content:second}])
  await send('客户已正式废止订单单次查询上限')
  await flush()
  expect((await snapshot()).automaticMemories).toEqual([])
  expect(contexts).toEqual([users.owner,users.owner,users.owner])
  expect(db.prepare('SELECT revision,active FROM project_automatic_memories WHERE project_id=? ORDER BY revision').all(id))
    .toEqual([{revision:1,active:0},{revision:2,active:0}])
})

it('does not turn a colleague’s preferences, private strings, ungrounded facts or temporary actions into project requirements',async()=>{
  chat.mockImplementation(async (_db,_cfg,req)=>{
    const {text}=JSON.parse(req.user)
    return {actions:[fact(text === '普通会话没有决定' ? first : text)]}
  })
  await send(first,'colleague')
  await send('我习惯只用简体中文')
  await send('临时关闭订单缓存用于调试')
  await send('口令：test-only')
  await send('普通会话没有决定')
  await flush()
  expect(chat).toHaveBeenCalledTimes(2)
  expect((await snapshot()).automaticMemories).toEqual([])
  const quote='订单查询改用游标分页后实测耗时减少一半'
  chat.mockResolvedValue({actions:[{...fact(quote),kind:'experience',basis:'verified',topic:'游标分页'}]})
  const src=await send(quote,'colleague')
  await flush()
  expect((await snapshot()).automaticMemories).toMatchObject([{kind:'experience',module:'订单',content:quote}])
  expect((await request('colleague','DELETE','/'+id+'/conversation/'+src+'?expectedRevision=1')).statusCode).toBe(200)
  expect((await snapshot()).automaticMemories).toEqual([])
})

it('invalidates a late answer after an edit and allows unrelated projects to progress during the wait',async()=>{
  let finish!: (value: unknown) => void
  chat.mockImplementation(async (_db,_cfg,req)=>{
    if(JSON.parse(req.user).text === first) return new Promise(resolve=>{finish=resolve as typeof finish})
    return {actions:[fact(second)]}
  })
  const other=await create(), src=await send(first)
  worker.wake()
  await vi.waitFor(()=>expect(finish).toBeDefined())
  await send(second,'owner',other)
  worker.wake()
  await vi.waitFor(()=>expect(worker.snapshot(other)).toMatchObject([{content:second}]))
  const changed=await request('owner','PATCH','/'+id+'/conversation/'+src,{expectedRevision:1,text:'临时调试，先不考虑这个方案'})
  expect(changed.statusCode).toBe(200)
  finish({actions:[fact(first)]})
  await flush()
  expect((await snapshot()).automaticMemories).toEqual([])
})

it('preserves a human decision, checks source permissions and role again after inference',async()=>{
  chat.mockResolvedValue({actions:[fact(first)]})
  await send(first)
  await flush()
  const manual=(await request('owner','POST','/'+id+'/decisions',{content:second})).json().data
  expect((await request('owner','PATCH','/'+id+'/decisions/'+manual.id,{expectedRevision:1,status:'active'})).statusCode).toBe(200)
  await send(first)
  await flush()
  expect((await snapshot()).automaticMemories).toEqual([])
  expect((await snapshot()).decisions).toMatchObject([{status:'active',content:second}])
  const quote='订单列表验证了分页查询可以避免读取大量数据'
  chat.mockImplementation(async()=>{
    db.prepare('UPDATE project_members SET role=? WHERE user_id=? AND project_id=?').run('viewer',users.colleague,id)
    return {actions:[{...fact(quote),kind:'experience',basis:'verified',topic:'游标分页'}]}
  })
  await send(quote,'colleague')
  await flush()
  expect((await snapshot()).automaticMemories).toEqual([])
})

it('pins each evaluation to the approved project model and fails closed on malformed or unavailable AI',async()=>{
  const path='/'+id+'/conversation/settings'
  const previous=(await request('owner','GET',path)).json().data.revision
  await request('owner','PATCH',path,{expectedRevision: previous,modelId:'other'})
  chat.mockImplementationOnce(async(_db,_cfg,req)=>{
    expect(req.projectModelId).toBe('other')
    db.prepare('UPDATE projects SET conversation_settings_revision=conversation_settings_revision+1 WHERE id=?').run(id)
    return {actions:[fact(first)]}
  }).mockResolvedValueOnce({actions:[{...fact(first),sourceMessageId:randomUUID()}]})
    .mockRejectedValueOnce(new Error('unit test'))
  await send(first)
  await flush()
  await send(first)
  await send(first)
  await flush()
  expect(chat.mock.calls.map(([, ,req])=>req.projectModelId)).toEqual(['other','other','other'])
  expect((await snapshot()).automaticMemories).toEqual([])
})

it('keeps scope during simultaneous corrections without allowing a colleague to modify another author’s memory',async()=>{
  const colleagueQuote='订单游标分页实测查询耗时减少一半'
  const next='订单游标分页实测耗时减少四分之一'
  const third='订单游标分页实测耗时减少三分之一'
  const action={...fact(colleagueQuote),kind:'experience',basis:'verified',topic:'游标分页'}
  chat.mockImplementation(async(_db,_cfg,req)=>{
    const {text,existing}=JSON.parse(req.user)
    const target=existing[0]?.id
    return {actions:[{...action,action:target?'update':'remember',targetId:target??null,quote:text}]}
  })
  await send(colleagueQuote,'owner')
  await send(next,'colleague')
  await send(third,'owner')
  await flush()
  expect((await snapshot()).automaticMemories).toMatchObject([{content:third,revision:2}])
  const before=(await snapshot()).automaticMemories
  chat.mockResolvedValue({actions:[{...action,targetId:before[0].id,action:'update',quote:'客户模块分页验证后更快',module:'客户'}]})
  await send('客户模块分页验证后更快')
  await flush()
  expect((await snapshot()).automaticMemories).toEqual(before)
})

it('rejects clipped conditions, negation, invented topics, and personal observations promoted to policy', async () => {
  const unsupported = [
    ['只限调试，' + first,first],
    [first + '，但仅限当前分支',first],
    ['以下只在开发环境生效。' + first,first],
    [first + '。上面这句话不是真的。',first],
    ['并非' + first,first],
    ['订单单次查询上限为 500 条时实测耗时最短','订单单次查询上限为 500 条时实测耗时最短'],
    [first,first,'银行账户权限'],
    [first,first,'查询上限鉴权'],
    ['只限调试，订单关闭校验','订单关闭校验','关闭校验']
  ]
  for(const [text,quote,topic] of unsupported) {
    chat.mockResolvedValue({actions:[{...fact(quote),topic:topic??'单次查询上限'}]})
    await send(text)
    await flush()
    expect((await snapshot()).automaticMemories,text).toEqual([])
  }
  chat.mockResolvedValue({actions:[{...fact(first),topic:'单次上限'}]})
  await send('评审结束。'+first+'。')
  await flush()
  expect((await snapshot()).automaticMemories).toMatchObject([{content:first,topic:'单次上限'}])
})

it('preserves human messages even if the memory queue rejects a write', async () => {
  db.exec("CREATE TEMP TRIGGER reject_memory BEFORE INSERT ON project_memory_queue BEGIN SELECT RAISE(ABORT,'queue unavailable'); END")
  try {
    const sent=await send(first)
    expect((await request('owner','GET','/'+id+'/conversation')).json().data.messages).toMatchObject([{id:sent,text:first}])
    expect(chat).not.toHaveBeenCalled()
  } finally {
    db.exec('DROP TRIGGER reject_memory')
  }
})
