import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { openDb, type DB } from '../src/db/index.js'
import { testConfig } from '../src/config.js'
import { buildApp } from '../src/app.js'
import { createUser, setUserGroups } from '../src/dao/users.js'
import { ensureOrgScope } from '../src/server.js'
import { drain } from '../src/kb/ingest/worker.js'
import { createEmbedder } from '../src/models/embedder.js'

// 自动安全检查是共享发布的落点。
//   · 安全检查通过即发布，无需人工审批；
//   · 通过后当天可检索(闭环真的闭上了);
//   · 发布后的内容可由管理员维护。

let storageDir: string
let cfg: ReturnType<typeof testConfig>

interface Ctx {
  db: DB
  app: FastifyInstance
  orgScope: string
  teamScope: string
}

async function setup(): Promise<Ctx> {
  const db = openDb({ path: ':memory:' })
  const orgScope = ensureOrgScope(db)

  const now = Date.now()
  db.prepare("INSERT INTO groups VALUES ('g_fin','财务部',NULL,'',?)").run(now)
  const teamScope = 's_fin'
  db.prepare("INSERT INTO scopes VALUES (?,'team','g_fin','财务部')").run(teamScope)

  await createUser(db, { username: 'admin', password: 'admin-password', role: 'admin', clearance: 2 })
  await createUser(db, { username: 'curator', password: 'curator-password', role: 'curator' })
  const alice = await createUser(db, { username: 'alice', password: 'alice-password' })
  const bob = await createUser(db, { username: 'bob', password: 'bob-password' })
  setUserGroups(db, alice.id, ['g_fin'])
  setUserGroups(db, bob.id, [])

  return { db, app: buildApp({ db, cfg, serveWeb: false }), orgScope, teamScope }
}

async function login(app: FastifyInstance, u: string, p: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { username: u, password: p, deviceId: 'dev1' }
  })
  return res.json().data.accessToken
}

const bearer = (t: string): Record<string, string> => ({ authorization: `Bearer ${t}` })

const memoryPayload = {
  kind: 'convention' as const,
  content: '报销单需直属上级先签字再交财务。',
  rationale: '财务需要审批留痕才能入账。'
}

beforeEach(() => {
  storageDir = mkdtempSync(join(tmpdir(), 'echo-promo-'))
  cfg = testConfig({ storageDir })
})

afterEach(() => {
  rmSync(storageDir, { recursive: true, force: true })
})

describe('提交', () => {
  it('组织经验提交已下线', async () => {
    const { app, orgScope } = await setup()
    const token = await login(app, 'alice', 'alice-password')
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/promotions',
      headers: bearer(token),
      payload: { payloadType: 'memory', payload: memoryPayload, source: 'qa', targetScope: orgScope }
    })
    expect(res.statusCode).toBe(400)
  })

  // 关键约束:提交不等于生效。未审核的内容绝不能被检索到。
  it('不能向无权访问的范围提交', async () => {
    const { app, teamScope } = await setup()
    const token = await login(app, 'bob', 'bob-password')
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/promotions',
      headers: bearer(token),
      payload: { payloadType: 'document', payload: { title: '差旅', text: memoryPayload.content }, source: 'qa', targetScope: teamScope }
    })
    expect(res.statusCode).toBe(403)
  })

  it('拒绝格式非法的内容', async () => {
    const { app, orgScope } = await setup()
    const token = await login(app, 'alice', 'alice-password')
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/promotions',
      headers: bearer(token),
      payload: {
        payloadType: 'memory',
        payload: { kind: 'not-a-kind', content: '' },
        source: 'qa',
        targetScope: orgScope
      }
    })
    expect(res.statusCode).toBe(400)
  })

  it('提交人能看到自己的提交与状态', async () => {
    const { app, orgScope } = await setup()
    const token = await login(app, 'alice', 'alice-password')
    await app.inject({
      method: 'POST',
      url: '/api/v1/promotions',
      headers: bearer(token),
      payload: { payloadType: 'document', payload: { title: '差旅', text: memoryPayload.content }, source: 'meeting', targetScope: orgScope }
    })
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/promotions/mine',
      headers: bearer(token)
    })
    const items = res.json().data
    expect(items).toHaveLength(1)
    expect(items[0].state).toBe('approved')
    // payload 已解析成对象,前端不必再 JSON.parse
    expect(items[0].payload.text).toContain('报销单')
    const submissions = await app.inject({ url: '/api/v1/submissions', headers: bearer(token) })
    expect(submissions.json().data.items).toContainEqual(expect.objectContaining({
      kind: 'document',
      title: '差旅',
      state: 'approved'
    }))
  })

  it('普通成员看不到审核队列', async () => {
    const { app } = await setup()
    const token = await login(app, 'alice', 'alice-password')
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/promotions',
      headers: bearer(token)
    })
    expect(res.statusCode).toBe(403)
  })
})

describe('审核', () => {
  async function submit(
    ctx: Ctx,
    token: string,
    scope: string,
    payloadType: 'document',
    payload: unknown
  ): Promise<string> {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/promotions',
      headers: bearer(token),
      payload: { payloadType, payload, source: 'qa', targetScope: scope }
    })
    return res.json().data.promotionId
  }

  it('通过文档类提交会触发摄取并可检索', async () => {
    const ctx = await setup()
    const aliceToken = await login(ctx.app, 'alice', 'alice-password')
    const adminToken = await login(ctx.app, 'admin', 'admin-password')
    const id = await submit(ctx, aliceToken, ctx.orgScope, 'document', {
      title: '周会决议',
      text: '# 周会决议\n\n本季度起,采购申请统一走线上流程,纸质单据不再受理。',
      sourceType: 'meeting'
    })

    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/promotions/${id}/approve`,
      headers: bearer(adminToken)
    })
    expect(res.statusCode).toBe(200)

    await drain({ db: ctx.db, cfg, embedder: createEmbedder(cfg) })
    const found = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/retrieve',
      headers: bearer(aliceToken),
      payload: { query: '采购申请流程' }
    })
    expect(found.json().data.chunks.length).toBeGreaterThan(0)
  })

})
