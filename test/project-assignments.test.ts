import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { testConfig } from '../src/config.js'
import { openDb, type DB } from '../src/db/index.js'
import { createDocumentFamily } from '../src/dao/documents.js'
import { createUser } from '../src/dao/users.js'
import { ensureOrgScope } from '../src/server.js'
import { callStructuredChat } from '../src/models/structured-chat.js'
import { AutomaticProjectMemory } from '../src/projects/automatic-memory.js'

vi.mock('../src/models/structured-chat.js', () => ({ callStructuredChat: vi.fn() }))

let app: FastifyInstance
let db: DB
let dir: string
let users: Record<string, string>
let tokens: Record<string, string>

function request(user: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) {
  return app.inject({ method, url, headers: { authorization: `Bearer ${tokens[user]}` }, payload: payload as never })
}
async function project(name = '交付项目') {
  return (await request('owner', 'POST', '/api/v1/projects', { name })).json().data as { id: string; scopeId: string }
}
function conversation(id: string): string { return `/api/v1/projects/${id}/conversation` }
async function invite(id: string, username: string, role = 'collaborator') {
  return request('owner', 'POST', `/api/v1/projects/${id}/members`, { username, role })
}
beforeEach(async () => {
  // 分工与自动记忆共用模型入口，本组只为分工请求安排模型响应。
  vi.spyOn(AutomaticProjectMemory.prototype, 'enqueue').mockImplementation(() => {})
  vi.mocked(callStructuredChat).mockReset().mockResolvedValue(null)
  dir = mkdtempSync(join(tmpdir(), 'echo-assignments-'))
  db = openDb({ path: ':memory:' })
  ensureOrgScope(db)
  users = {}
  tokens = {}
  for (const username of ['owner', 'colleague', 'outsider']) {
    users[username] = (await createUser(db, { username, password: 'password-123', role: 'member' })).id
  }
  app = buildApp({ db, cfg: testConfig({ storageDir: dir, chatModel: 'test', chatKey: 'test-key', projectChatModels: ['approved-specialist'] }), serveWeb: false })
  for (const username of Object.keys(users)) {
    tokens[username] = (await app.inject({
      method: 'POST', url: '/api/v1/auth/login',
      payload: { username, password: 'password-123', deviceId: `conversation-${username}` }
    })).json().data.accessToken
  }
})
afterEach(async () => {
  await app?.close()
  vi.restoreAllMocks()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

function file(scopeId: string) {
  const id = randomUUID(), title = '任务输入.txt', family = createDocumentFamily(db,{ scopeId, title, ownerId:users.owner })
  db.prepare(`INSERT INTO documents(id,scope_id,title,source_type,content_hash,status,family_id,created_at,updated_at)
    VALUES (?,?,?,'txt',?,'ready',?,?,?)`).run(id,scopeId,title,randomUUID(),family,Date.now(),Date.now())
  db.prepare('UPDATE document_families SET current_document_id=? WHERE id=?').run(id,family)
  return { id, title, version:1 }
}

async function message(projectId: string, text: string, attachmentIds: string[] = []) {
  const result = await request('owner','POST',conversation(projectId),{ clientRequestId:randomUUID(), text, attachmentIds })
  expect(result.statusCode,result.body).toBe(200)
  const { id, revision } = result.json().data
  return { id,revision } as { id:string; revision:number }
}

const base = (id:string) => '/api/v1/projects/' + id
async function snapshot(id: string) { return (await request('owner','GET',base(id))).json().data }

describe('project assignments', () => {
  it('plans read-only with the configured model, selected message revisions and allowed people only', async () => {
    const p = await project(), path = base(p.id)+'/assignments/plan', expert = randomUUID()
    await invite(p.id,'colleague','viewer')
    await request('owner','PATCH',conversation(p.id)+'/settings',{ expectedRevision:1, modelId:'approved-specialist' })
    await request('owner','PUT',conversation(p.id)+'/experts/'+expert,{ name:'测试专家', mode:'mention', instructions:'专家的单独指令' })
    await message(p.id,'与分工无关')
    const source = await message(p.id,'下周起草评审报告')
    const suggestion = { id:'one', title:'评审报告', owner:users.owner, sourceMessageIds:[source.id], collaboratingExperts:[expert] }
    const input = { sources:[source] }
    expect((await request('colleague','POST',path,input)).statusCode).toBe(403)
    expect((await request('outsider','POST',path,input)).statusCode).toBe(404)
    expect((await request('owner','POST',path,{ sources:[{ ...source,revision:99 }] })).statusCode).toBe(409)
    expect((await request('owner','POST',path,{ ...input, question:'extra' })).statusCode).toBe(400)
    expect(callStructuredChat).not.toHaveBeenCalled()
    vi.mocked(callStructuredChat).mockResolvedValueOnce({ tasks:[suggestion] })
    const result = await request('owner','POST',path,input)
    expect(result.statusCode,result.body).toBe(200)
    expect(result.json().data).toMatchObject({ tasks:[suggestion],projectRevision:(await snapshot(p.id)).revision })
    const call = vi.mocked(callStructuredChat).mock.calls[0][2]
    expect(call.projectModelId).toBe('approved-specialist')
    expect(JSON.parse(call.user)).toMatchObject({ messages:[{ id:source.id,text:'下周起草评审报告' }],members:[{id:users.owner}] })
    expect(call.user).not.toContain('与分工无关')
    expect(call.user).not.toContain('专家的单独指令')
    expect((await snapshot(p.id)).tasks).toEqual([])
    vi.mocked(callStructuredChat).mockResolvedValueOnce({ tasks:[{ ...suggestion,sourceMessageIds:[randomUUID()] }] })
    expect((await request('owner','POST',path,input)).statusCode).toBe(502)
    vi.mocked(callStructuredChat).mockImplementationOnce(async () => {
      db.prepare('UPDATE project_chat_messages SET revision=revision+1 WHERE id=?').run(source.id)
      return { tasks:[suggestion] }
    })
    expect((await request('owner','POST',path,input)).statusCode).toBe(409)
  })

  it('atomically creates the graph, replays identical confirmations and publishes task references just once', async () => {
    const p = await project(), path = base(p.id)+'/assignments', expert = randomUUID()
    await invite(p.id,'colleague')
    await request('owner','PUT',conversation(p.id)+'/experts/'+expert,{ name:'产品专家',mode:'mention' })
    const doc = file(p.scopeId)
    const first = await message(p.id,'整理材料',[doc.id]), second = await message(p.id,'汇总')
    const input = {
      clientRequestId:randomUUID(), sources:[first,second], tasks:[
        { id:'summary',title:'评审简报',sourceMessageIds:[first.id,second.id],executor:'echo',
          dependencyIds:['matrix'],reviewerId:users.colleague,collaboratorIds:[users.owner],dueAt:'2030-04-01',expectedOutputs:'简报' },
        { id:'matrix',title:'竞品矩阵',sourceMessageIds:[first.id],assigneeId:users.owner,expertIds:[expert],inputResources:[doc] }
      ]
    }
    const created = await request('owner','POST',path,input)
    expect(created.statusCode,created.body).toBe(200)
    const receipt = created.json().data, [summary,matrix] = receipt.tasks
    expect((await request('owner','POST',path,input)).json().data).toEqual(receipt)
    expect((await request('colleague','POST',path,{ ...input,clientRequestId:randomUUID() })).json().data).toEqual(receipt)
    expect((await request('owner','POST',path,{ ...input, tasks:[input.tasks[1]] })).statusCode).toBe(409)
    const state = await snapshot(p.id)
    expect(state.tasks).toHaveLength(2)
    expect(state.tasks).toContainEqual(expect.objectContaining({
      id:summary.id, assignmentId:receipt.id, assignmentItemId:'summary', assignmentSources:[first,second],
      sourceMessageId:second.id, sourceMessageIds:[first.id,second.id],
      creatorId:users.owner, executor:'echo', reviewerId:users.colleague, collaboratorIds:[users.owner],
      dependencyIds:[matrix.id], dueAt:'2030-04-01',expectedOutputs:'简报', status:'pending'
    }))
    expect(state.tasks).toContainEqual(expect.objectContaining({ id:matrix.id, expertIds:[expert],inputResources:[doc] }))
    const page = async () => (await request('owner','GET',conversation(p.id))).json().data.messages
    expect(await page()).toHaveLength(4)
    expect(JSON.stringify(await page())).toContain('评审简报')
    db.prepare('UPDATE documents SET sensitivity=2 WHERE id=?').run(doc.id)
    expect((await snapshot(p.id)).tasks).toEqual([])
    expect(JSON.stringify(await page())).not.toContain('评审简报')
    expect((await request('owner','POST',path,input)).statusCode).toBe(403)
  })

  it('rejects invalid graphs, foreign documents, invalid actors and rolled-back partial inserts', async () => {
    const p = await project(), other = await project('另一项目'), path = base(p.id)+'/assignments'
    const source = await message(p.id,'工作安排')
    const one = { id:'a', title:'准备',sourceMessageIds:[source.id] }
    const two = { ...one, id:'b',title:'汇总',dependencyIds:['a'] }
    const send = (a:object,b:object=two) => request('owner','POST',path,{ clientRequestId:randomUUID(), sources:[source],tasks:[a,b] })
    expect((await send({ ...one,dependencyIds:['b'] })).statusCode).toBe(409)
    for (const patch of [
      { sourceMessageIds:[] },{ sourceMessageIds:[randomUUID()] },{ dependencyIds:['a'] },{ dependencyIds:['c'] },
      { reviewerId:users.outsider },{ assigneeId:users.outsider },{ collaboratorIds:[users.outsider] },{ expertIds:[randomUUID()] }
    ]) expect((await send({ ...one,...patch })).statusCode).toBe(400)
    expect((await send(one,{ ...two,inputResources:[file(other.scopeId)] })).statusCode).toBe(409)
    expect((await send(one,{ ...two,inputResources:[{ ...file(p.scopeId),version:2 }] })).statusCode).toBe(409)
    expect((await send({ ...one,dueAt:'2030-04-02' },{ ...two,dueAt:'2030-04-01' })).statusCode).toBe(400)
    db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON project_tasks WHEN NEW.title='汇总'
      BEGIN SELECT RAISE(ABORT, 'test'); END`)
    expect((await send(one)).statusCode).toBeGreaterThanOrEqual(400)
    expect((await snapshot(p.id)).tasks).toEqual([])
    expect(db.prepare('SELECT count(*) AS n FROM project_assignments').get()).toEqual({ n:0 })
    db.exec('DROP TRIGGER fail_second')
    expect((await send(one)).statusCode).toBe(200)
  })

  it('edits a manual task with compare-and-swap and rejects stale, active, cyclic or unauthorized changes', async () => {
    const p = await project(), path = base(p.id)
    await invite(p.id,'colleague')
    const old = (await request('owner','POST',path+'/tasks',{ title:'既有工作项' })).json().data.id
    const item = { id:'one',title:'单项任务',dependencyIds:[old],executor:'echo',assigneeId:users.owner }
    const payload = { clientRequestId:randomUUID(),mode:'single',sources:[],tasks:[item] }
    const created = await request('owner','POST',path+'/assignments',payload)
    expect(created.statusCode,created.body).toBe(200)
    const id = created.json().data.tasks[0].id
    expect((await snapshot(p.id)).tasks.find((task: {id:string}) => task.id === id)).not.toHaveProperty('assignmentSources')
    expect((await request('owner','POST',path+'/assignments',payload)).json().data).toEqual(created.json().data)
    const edit = (task:string, body:object, user = 'owner') => request(user,'PATCH',path+'/tasks/'+task+'/dependencies',body)
    const clear = { expectedRevision:1, dependencyIds:[] }
    expect((await edit(old,{ ...clear,dependencyIds:[id] })).statusCode).toBe(409)
    expect((await edit(id,clear,'colleague')).statusCode).toBe(403)
    expect((await edit(id,{ ...clear,dependencyIds:[randomUUID()] })).statusCode).toBe(400)
    const grant = { expectedRevision:1, deviceId:randomUUID(),clientRequestId:randomUUID() }
    expect((await request('owner','POST',path+'/tasks/'+id+'/grant',grant)).statusCode).toBe(200)
    expect(db.prepare('SELECT id FROM project_execution_grants WHERE task_id=?').get(id)).toEqual({ id:grant.clientRequestId })
    const doc = file(p.scopeId)
    expect((await edit(id,{ ...clear,inputResources:[doc] })).statusCode).toBe(200)
    expect(db.prepare('SELECT id FROM project_execution_grants WHERE task_id=?').get(id)).toBeUndefined()
    const staleClaim = { expectedRevision:2, grantId:grant.clientRequestId, sessionId:randomUUID(),deviceId:grant.deviceId }
    expect((await request('owner','POST',path+'/tasks/'+id+'/claim',staleClaim)).statusCode).toBe(409)
    expect((await edit(id,clear)).statusCode).toBe(409)
    expect((await edit(old,{ ...clear,dependencyIds:[id] })).statusCode).toBe(200)
    expect((await snapshot(p.id)).tasks).toContainEqual(expect.objectContaining({ id,revision:2,dependencyIds:[],inputResources:[doc] }))
    db.prepare(`INSERT INTO project_execution_claims (task_id,project_id,actor_id,session_id,task_revision,expires_at)
      VALUES (?,?,?,?,?,?)`).run(id,p.id,users.owner,randomUUID(),2,Date.now()+60000)
    expect((await edit(id,{ ...clear,expectedRevision:2 })).statusCode).toBe(409)
    db.prepare('DELETE FROM project_execution_claims WHERE task_id=?').run(id)
    db.prepare("UPDATE project_tasks SET status='in_progress' WHERE id=?").run(id)
    expect((await edit(id,{ ...clear,expectedRevision:2 })).statusCode).toBe(409)
  })
})
