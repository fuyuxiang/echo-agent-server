import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { testConfig } from '../src/config.js'
import { createUser } from '../src/dao/users.js'
import { openDb, type DB } from '../src/db/index.js'
import { ensureOrgScope } from '../src/server.js'

let db: DB, app: FastifyInstance, directory: string, org: string, alice: string, bob: string
const authorization = (token: string) => ({ authorization: `Bearer ${token}` })

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'echo-experts-'))
  db = openDb({ path: ':memory:' })
  org = ensureOrgScope(db)
  const user = await createUser(db, { username: 'alice', password: 'expert-test-password' })
  await createUser(db, { username: 'bob', password: 'expert-test-password' })
  db.prepare("INSERT INTO groups(id,name,created_at) VALUES ('design','设计组',1)").run()
  db.prepare("INSERT INTO user_groups(user_id,group_id) VALUES (?,'design')").run(user.id)
  db.prepare("INSERT INTO scopes(id,kind,group_id,name) VALUES ('design-scope','team','design','设计组')").run()
  app = buildApp({ db, cfg: testConfig({ storageDir: directory }), serveWeb: false })
  const login = async (username: string) => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login',
      payload: { username, password: 'expert-test-password', deviceId: username } })
    return response.json().data.accessToken as string
  }
  alice = await login('alice')
  bob = await login('bob')
})

afterEach(async () => {
  await app?.close()
  db?.close()
  rmSync(directory, { recursive: true, force: true })
})

const definition = {
  name: '研发协作专家', description: '技术方案整理', prompt: '梳理需求。\n输出交付清单。', skills: ['文档检查'],
  capabilities: {
    tools: ['read_file'], disallowedTools: ['shell'], discoverSkills: false, inheritSkills: true,
    mcpServers: ['reports'], mcpInheritance: { named: ['reports'] },
    agentsMd: true, injectDefaultTools: true, promptMode: 'extend'
  }
}
function publish(scopeId: string, token = alice, prompt = definition.prompt) {
  return app.inject({ method: 'POST', url: '/api/v1/experts', headers: authorization(token),
    payload: { ...definition, scopeId, prompt } })
}

it('同一专家可重试上传，授权成员可搜索和下载，上传记录只显示本人', async () => {
  const first = await publish(org)
  expect(first.statusCode).toBe(200)
  const { id } = first.json().data
  expect((await publish(org)).json().data).toEqual({ id, revision: 1 })
  const list = await app.inject({ url: '/api/v1/experts?q=' + encodeURIComponent('方案'), headers: authorization(bob) })
  expect(list.json().data).toMatchObject({ total: 1, items: [{ id, name: definition.name }] })
  expect(list.json().data.items[0]).not.toHaveProperty('prompt')
  const detail = await app.inject({ url: `/api/v1/experts/${id}?protocol=2`, headers: authorization(bob) })
  expect(detail.json().data).toMatchObject(definition)
  const mine = await app.inject({ url: '/api/v1/experts?mine=true', headers: authorization(bob) })
  expect(mine.json().data.total).toBe(0)
})

it('拒绝非成员查询、下载或上传团队专家', async () => {
  const created = await publish('design-scope')
  expect(created.statusCode).toBe(200)
  const { id } = created.json().data
  const list = await app.inject({ url: '/api/v1/experts?scopeId=design-scope', headers: authorization(bob) })
  expect(list.json().data.total).toBe(0)
  expect((await app.inject({ url: `/api/v1/experts/${id}?protocol=2`, headers: authorization(bob) })).statusCode).toBe(404)
  expect((await publish('design-scope', bob)).statusCode).toBe(403)
})

it('声明新版协议，并保留撤回历史、版本检查与重新发布能力', async () => {
  const bootstrap = await app.inject({ url: '/api/v1/client/bootstrap', headers: authorization(alice) })
  expect(bootstrap.json().data.organizationExperts).toEqual({ version: 2 })
  const first = await publish(org)
  const { id } = first.json().data
  const detail = (token: string) => app.inject({ url: `/api/v1/experts/${id}?protocol=2`, headers: authorization(token) })
  const withdraw = (token: string, revision: number) => app.inject({
    method: 'POST', url: `/api/v1/experts/${id}/withdraw`, headers: authorization(token), payload: { revision }
  })

  expect((await app.inject({ url: `/api/v1/experts/${id}`, headers: authorization(bob) })).statusCode).toBe(426)
  expect((await publish(org, alice, '更新后核对验收清单。')).json().data).toEqual({ id, revision: 2 })
  expect((await withdraw(bob, 2)).statusCode).toBe(404)
  expect((await withdraw(alice, 1)).statusCode).toBe(409)
  const withdrawn = { id, revision: 3, state: 'withdrawn' }
  expect((await withdraw(alice, 2)).json().data).toEqual(withdrawn)
  expect((await withdraw(alice, 2)).json().data).toEqual(withdrawn)
  expect((await detail(bob)).statusCode).toBe(404)
  expect((await detail(alice)).json().data).toMatchObject({ ...withdrawn, canWithdraw: false })
  expect((await app.inject({ url: '/api/v1/experts', headers: authorization(bob) })).json().data.total).toBe(0)
  expect((await app.inject({ url: '/api/v1/experts?mine=true', headers: authorization(alice) })).json().data.items)
    .toMatchObject([{ ...withdrawn, canWithdraw: false }])

  expect((await publish(org, alice, '更新后核对验收清单。')).json().data).toEqual({ id, revision: 4 })
  expect((await detail(bob)).json().data).toMatchObject({ id, revision: 4, state: 'published', capabilities: definition.capabilities })
})

it('旧记录需要作者重新发布，拒绝缺能力或包含内联配置的提交', async () => {
  const user = db.prepare("SELECT id FROM users WHERE username = 'alice'").get() as { id: string }
  db.prepare(`INSERT INTO organization_experts (id, scope_id, owner_id, name, description, prompt, skills_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('legacy', org, user.id, definition.name, definition.description, definition.prompt, '[]', 1)
  const read = (token = bob) => app.inject({ url: '/api/v1/experts/legacy?protocol=2', headers: authorization(token) })
  expect((await read()).statusCode).toBe(404)
  expect((await app.inject({ url: '/api/v1/experts', headers: authorization(bob) })).json().data.total).toBe(0)
  expect((await app.inject({ url: '/api/v1/experts?mine=true', headers: authorization(alice) })).json().data.items)
    .toMatchObject([{ id: 'legacy', revision: 1, state: 'legacy', canWithdraw: true }])
  expect((await read(alice)).json().data).toMatchObject({ revision: 1, state: 'legacy', capabilities: null })
  for (const capabilities of [undefined, { ...definition.capabilities, mcpServers: [{ local: { command: 'example' } }] }]) {
    const response = await app.inject({ method: 'POST', url: '/api/v1/experts', headers: authorization(alice),
      payload: { ...definition, scopeId: org, capabilities } })
    expect(response.statusCode).toBe(400)
  }
  expect((await publish(org)).json().data).toEqual({ id: 'legacy', revision: 2 })
  expect((await read()).json().data).toMatchObject({ revision: 2, state: 'published', capabilities: definition.capabilities })
})
