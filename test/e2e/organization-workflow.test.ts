import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { fixtureIntoDb } from '../../eval/fixture.js'
import { buildApp } from '../../src/app.js'
import { testConfig } from '../../src/config.js'
import { createUser, setUserGroups } from '../../src/dao/users.js'
import { openDb, type DB } from '../../src/db/index.js'
import { ensureOrgScope } from '../../src/server.js'

const password = 'test-password'
const publicDoc = 'd_reimburse_v3'
const financeDoc = 'd_fin_internal'
const tempDir = mkdtempSync(join(tmpdir(), 'echo-e2e-'))
const dbPath = join(tempDir, 'echo.db')
let db: DB
let app: FastifyInstance
let financeUserId: string

beforeAll(async () => {
  db = openDb({ path: dbPath })
  ensureOrgScope(db)
  await fixtureIntoDb(dbPath)
  db.prepare("UPDATE enterprise_policy SET offline_enterprise=1 WHERE id='default'").run()
  const financeGroup = db.prepare("SELECT id FROM groups WHERE name='财务部'").get() as { id: string }
  const financeUser = await createUser(db, { username: 'finance', password, role: 'member' })
  financeUserId = financeUser.id
  setUserGroups(db, financeUserId, [financeGroup.id])
  await createUser(db, { username: 'admin', password, role: 'admin' })
  await createUser(db, { username: 'member', password, role: 'member' })
  app = buildApp({ db, cfg: testConfig({ storageDir: join(tempDir, 'storage') }), serveWeb: false })
})

afterAll(async () => {
  try {
    await app?.close()
  } finally {
    db?.close()
    rmSync(tempDir, { recursive: true, force: true })
  }
})

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

async function login(username: string, deviceId: string): Promise<{ accessToken: string; refreshToken: string }> {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/auth/login', payload: { username, password, deviceId }
  })
  expect(response.statusCode, response.body).toBe(200)
  return response.json().data
}

async function retrieve(token: string, query: string): Promise<string[]> {
  const response = await app.inject({
    method: 'POST', url: '/api/v1/retrieve', headers: bearer(token), payload: { query, limit: 5 }
  })
  expect(response.statusCode, response.body).toBe(200)
  return response.json().data.chunks.map((chunk: { docId: string }) => chunk.docId)
}

describe('组织检索与增量同步端到端流程', () => {
  it('登录后能检索组织公开文档', async () => {
    const { accessToken } = await login('member', 'retrieve')
    expect(await retrieve(accessToken, '报销需要几级审批')).toContain(publicDoc)
  })

  it('通过管理接口移出财务组，原令牌失效且重新登录后无法检索组内文档', async () => {
    const { accessToken } = await login('finance', 'finance-retrieve')
    const query = '财务内部流程 OA-9001'
    expect(await retrieve(accessToken, query)).toContain(financeDoc)

    const admin = await login('admin', 'admin-groups')
    const response = await app.inject({
      method: 'PATCH', url: `/api/v1/admin/users/${financeUserId}`,
      headers: bearer(admin.accessToken), payload: { groupIds: [] }
    })
    expect(response.statusCode, response.body).toBe(200)
    const expired = await app.inject({
      method: 'POST', url: '/api/v1/retrieve', headers: bearer(accessToken), payload: { query }
    })
    expect(expired.statusCode).toBe(401)
    const fresh = await login('finance', 'finance-retrieve')
    expect(await retrieve(fresh.accessToken, query)).not.toContain(financeDoc)
    expect(await retrieve(fresh.accessToken, '报销需要几级审批')).toContain(publicDoc)
  })

  it('设备登出后拒绝续期，未过期的 access token 仍可继续增量同步', async () => {
    const deviceId = 'sync'
    const { accessToken, refreshToken } = await login('member', deviceId)
    const headers = bearer(accessToken)
    const first = await app.inject({ url: `/api/v1/sync?deviceId=${deviceId}&limit=500`, headers })
    expect(first.statusCode, first.body).toBe(200)
    const { docs, nextCursor, hasMore } = first.json().data
    expect(docs).toContainEqual(expect.objectContaining({ docId: publicDoc }))
    expect(hasMore).toBe(false)
    expect(nextCursor).toEqual(expect.any(String))
    expect(nextCursor).not.toBe('')

    const logout = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers })
    expect(logout.statusCode, logout.body).toBe(200)
    const refresh = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } })
    expect(refresh.statusCode).toBe(401)

    const next = await app.inject({
      url: `/api/v1/sync?cursor=${encodeURIComponent(nextCursor)}&deviceId=${deviceId}&limit=500`, headers
    })
    expect(next.statusCode, next.body).toBe(200)
    expect(next.json().data).toMatchObject({ docs: [], memories: [], hasMore: false })
  })
})
