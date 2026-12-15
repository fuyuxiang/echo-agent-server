import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { openDb, type DB } from '../src/db/index.js'
import { createUser } from '../src/dao/users.js'
import { testConfig } from '../src/config.js'
import { ensureOrgScope } from '../src/server.js'
import { authenticateKey } from '../src/gateway/keys.js'

let app: FastifyInstance, db: DB
const password = 'console-test-password'
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
async function login(username: string, admin = false, deviceId = 'desktop-test') {
  return app.inject({ method: 'POST', url: admin ? '/api/v1/admin/auth/login' : '/api/v1/auth/login', payload: { username, password, deviceId } })
}
beforeEach(async () => {
  db = openDb({ path: ':memory:' })
  ensureOrgScope(db)
  await createUser(db, { username: 'admin', password, role: 'admin', clearance: 2 })
  await createUser(db, { username: 'member', password, role: 'member' })
  app = buildApp({ db, cfg: testConfig(), serveWeb: false })
})
afterEach(async () => { await app.close(); db.close() })

describe('删除组织成员', () => {
  it('仅允许管理员删除其他成员，拒绝删除仍负责项目的成员', async () => {
    const admin = (await login('admin', true)).json().data
    const member = (await login('member')).json().data
    const remove = (id: string, token = admin.accessToken) =>
      app.inject({ method: 'DELETE', url: `/api/v1/admin/users/${id}`, headers: bearer(token) })
    expect((await remove(admin.user.id, member.accessToken)).statusCode).toBe(403)
    expect((await remove(admin.user.id)).statusCode).toBe(400)
    expect((await remove('missing')).statusCode).toBe(404)

    const headers = bearer(member.accessToken)
    const project = (await app.inject({ method: 'POST', url: '/api/v1/projects', headers, payload: { name: '协作项目' } })).json().data
    const blocked = await remove(member.user.id)
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().msg).toContain('项目负责人')
    const url = `/api/v1/projects/${project.id}`
    expect((await app.inject({ url, headers })).statusCode).toBe(200)
    expect((await app.inject({ url, method: 'DELETE', headers, payload: { expectedRevision: project.revision } })).statusCode).toBe(200)
    expect((await remove(member.user.id)).statusCode).toBe(200)
  })

  it('可删除已禁用的成员，只清理该成员和其密钥的配额', async () => {
    const admin = (await login('admin', true)).json().data
    const headers = bearer(admin.accessToken)
    const member = (await login('member')).json().data
    const id = member.user.id
    const key = (await app.inject({ method: 'POST', url: '/api/v1/api-keys', headers, payload: { userId: id, name: '测试' } })).json().data
    const quota = (targetType: string, targetId: string) => app.inject({
      method: 'PUT', url: '/api/v1/quotas/new', headers, payload: { targetType, targetId, window: 'day', tokenLimit: 100 },
    })
    expect((await quota('user', id)).statusCode).toBe(200)
    expect((await quota('key', key.id)).statusCode).toBe(200)
    expect((await quota('user', admin.user.id)).statusCode).toBe(200)
    const url = `/api/v1/admin/users/${id}`
    expect((await app.inject({ method: 'PATCH', url, headers, payload: { status: 'disabled' } })).statusCode).toBe(200)
    expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(200)
    expect(db.prepare('SELECT target_id FROM quota_rules').all()).toEqual([{ target_id: admin.user.id }])
    expect((await quota('user', id)).statusCode).toBe(400)
    expect((await quota('key', key.id)).statusCode).toBe(400)
  })

  it('撤销所有凭证和成员关系，保留历史记录，同名新账号不会继承原有权限', async () => {
    const admin = (await login('admin', true)).json().data
    const headers = bearer(admin.accessToken)
    const group = (await app.inject({ method: 'POST', url: '/api/v1/admin/groups', headers, payload: { name: '研发' } })).json().data
    const id = (await createUser(db, {
      username: 'alice', displayName: '小林', password, departmentId: group.id, groupIds: [group.id],
    })).id
    const alice = (await login('alice')).json().data
    const second = (await login('alice', false, 'other-device')).json().data
    const asAlice = bearer(alice.accessToken)
    const key = (await app.inject({ method: 'POST', url: '/api/v1/api-keys', headers: asAlice, payload: { name: '测试' } })).json().data
    expect(authenticateKey(db, key.key)?.userId).toBe(id)
    await app.inject({ method: 'POST', url: '/api/v1/client/heartbeat', headers: asAlice, payload: {} })
    const project = (await app.inject({ method: 'POST', url: '/api/v1/projects', headers, payload: { name: '共享' } })).json().data
    const projectUrl = `/api/v1/projects/${project.id}`
    const added = await app.inject({ method: 'POST', url: `${projectUrl}/members`, headers, payload: { username: 'alice', role: 'collaborator' } })
    expect(added.statusCode).toBe(200)
    db.prepare(`INSERT INTO model_calls(id,user_id,source,model,protocol,started_at,outcome,accounting_state,total_tokens)
      VALUES('call',?,'desktop_chat','chat','chat',?,'succeeded','complete',123)`).run(id, Date.now() - 10)

    const url = `/api/v1/admin/users/${id}`
    expect((await app.inject({ method: 'DELETE', url, headers })).json().data).toEqual({ deleted: true })
    for (const { accessToken, refreshToken } of [alice, second]) {
      expect((await app.inject({ url: '/api/v1/me', headers: bearer(accessToken) })).statusCode).toBe(401)
      expect((await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken } })).statusCode).toBe(401)
    }
    expect(authenticateKey(db, key.key)).toBeUndefined()
    expect((await login('alice')).statusCode).toBe(401)
    expect((await app.inject({ url: '/api/v1/admin/users', headers })).json().data.map((u: {id:string}) => u.id)).not.toContain(id)
    expect((await app.inject({ url: `${url}/overview`, headers })).statusCode).toBe(404)
    expect((await app.inject({ method: 'PATCH', url, headers, payload: { status: 'active' } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: `${url}/password`, headers, payload: { password } })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(404)
    expect((await app.inject({ url: '/api/v1/api-keys', headers })).json().data.items).toEqual([])
    expect((await app.inject({ url: '/api/v1/admin/devices', headers })).json().data.items).not.toContainEqual(expect.objectContaining({ userId: id }))
    expect((await app.inject({ url: '/api/v1/admin/groups', headers })).json().data[0].memberCount).toBe(0)
    const snapshot = (await app.inject({ url: projectUrl, headers })).json().data
    expect(snapshot.revision).toBe(added.json().data.revision + 1)
    expect(snapshot.members).toMatchObject([{ userId: admin.user.id }])
    expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'member_removed', resourceId: id }))
    expect(db.prepare("SELECT actor_id FROM audit_logs WHERE action='user_change' AND target=? AND json_extract(detail,'$.deleted')").all(id))
      .toEqual([{ actor_id: admin.user.id }])

    const recreated = await app.inject({ method: 'POST', url: '/api/v1/admin/users', headers, payload: { username: 'alice', password } })
    const newId = recreated.json().data.id
    expect(newId).not.toBe(id)
    const replacement = (await login('alice')).json().data.user
    expect(replacement.groups).toEqual([])
    expect(replacement.scopes).toContain(`personal-${newId}`)
    expect(replacement.scopes).not.toContain(`personal-${id}`)
    expect(replacement.scopes).not.toContain(project.scopeId)
    expect((await app.inject({ url: '/api/v1/usage', headers })).json().data.rankings)
      .toMatchObject([{ userId: id, displayName: '小林', userDeleted: 1, totalTokens: 123 }])
    expect(db.pragma('foreign_key_check')).toEqual([])
  })
})

describe('administrator console boundary', () => {
  it.each(['member', 'curator'])('rejects a %s before issuing a console session', async role => {
    db.prepare('UPDATE users SET role=? WHERE username=?').run(role, 'member')
    const res = await login('member', true)
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ code: 4033, data: null })
    expect(res.headers['set-cookie']).toBeUndefined()
    expect((db.prepare('SELECT COUNT(*) AS n FROM refresh_tokens').get() as any).n).toBe(0)
    expect((db.prepare("SELECT last_seen_at AS lastSeen FROM users WHERE username='member'").get() as any).lastSeen).toBeNull()
  })
  it('also rejects a member through the former admin-web login contract', async () => {
    expect((await login('member', false, 'admin-web')).statusCode).toBe(403)
  })
  it('issues an isolated administrator cookie, verifies identity and rotates the session', async () => {
    const res = await login('admin', true)
    expect(res.statusCode).toBe(200)
    const data = res.json().data
    expect(app.jwt.decode<any>(data.accessToken)).toMatchObject({ device: 'admin-web', aud: 'admin-console' })
    expect(String(res.headers['set-cookie'])).toContain('echo_admin_refresh=')
    expect(String(res.headers['set-cookie'])).toContain('Path=/api/v1/admin/auth; HttpOnly; SameSite=Strict')
    expect((await app.inject({ url: '/api/v1/admin/auth/me', headers: bearer(data.accessToken) })).json().data.role).toBe('admin')
    const cookie = String(res.headers['set-cookie']).split(';')[0]
    const refresh = await app.inject({ method: 'POST', url: '/api/v1/admin/auth/refresh', headers: { cookie }, payload: {} })
    expect(refresh.statusCode).toBe(200)
    expect(refresh.json().data.refreshToken).not.toBe(data.refreshToken)
    expect((await app.inject({ method: 'POST', url: '/api/v1/admin/auth/refresh', headers: { cookie }, payload: {} })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { cookie }, payload: {} })).statusCode).toBe(400)
  })
  it('does not exchange or consume a desktop session at the console refresh endpoint', async () => {
    const desktop = (await login('member')).json().data
    const attempt = await app.inject({ method: 'POST', url: '/api/v1/admin/auth/refresh', payload: { refreshToken: desktop.refreshToken } })
    expect(attempt.statusCode).toBe(401)
    const refresh = await app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken: desktop.refreshToken } })
    expect(refresh.statusCode).toBe(200)
    expect((await app.inject({ url: '/api/v1/me', headers: bearer(refresh.json().data.accessToken) })).statusCode).toBe(200)
  })
  it('denies console identity and overview to desktop members and knowledge reviewers', async () => {
    for (const role of ['member', 'curator']) {
      db.prepare('UPDATE users SET role=? WHERE username=?').run(role, 'member')
      const token = (await login('member')).json().data.accessToken
      for (const url of ['/api/v1/admin/auth/me', '/api/v1/admin/workspace', '/api/v1/workspace']) {
        expect((await app.inject({ url, headers: bearer(token) })).statusCode).toBe(403)
      }
      expect((await app.inject({ url: '/api/v1/client/bootstrap', headers: bearer(token) })).statusCode).not.toBe(403)
    }
  })
  it('revokes a demoted administrator on every request and during renewal', async () => {
    const session = (await login('admin', true)).json().data
    db.prepare("UPDATE users SET role='member' WHERE username='admin'").run()
    const res = await app.inject({ url: '/api/v1/usage', headers: bearer(session.accessToken) })
    expect(res.statusCode).toBe(403)
    expect(res.json().code).toBe(4033)
    const refresh = await app.inject({ method: 'POST', url: '/api/v1/admin/auth/refresh', payload: { refreshToken: session.refreshToken } })
    expect(refresh.statusCode).toBe(403)
    expect(refresh.json().data).toBeNull()
  })
  it('rejects disabled administrators and clears the console cookie on logout', async () => {
    const session = (await login('admin', true)).json().data
    const out = await app.inject({ method: 'POST', url: '/api/v1/admin/auth/logout', headers: bearer(session.accessToken) })
    expect(out.statusCode).toBe(200)
    expect(String(out.headers['set-cookie'])).toContain('echo_admin_refresh=; Path=/api/v1/admin/auth; HttpOnly; SameSite=Strict; Max-Age=0')
    expect((await app.inject({ method: 'POST', url: '/api/v1/admin/auth/refresh', payload: { refreshToken: session.refreshToken } })).statusCode).toBe(401)
    db.prepare("UPDATE users SET status='disabled' WHERE username='admin'").run()
    expect((await login('admin', true)).statusCode).toBe(401)
  })
  it('reports shared knowledge and operational work rather than the administrator personal library', async () => {
    const admin = (db.prepare("SELECT id FROM users WHERE username='admin'").get() as any).id
    const now = Date.now()
    db.prepare('INSERT INTO documents(id,scope_id,title,source_type,storage_key,content_hash,status,sensitivity,volatility,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('private', `personal-${admin}`, 'private notes', 'txt', 'private.txt', 'private-hash', 'ready', 0, 'stable', now, now)
    db.prepare("INSERT INTO maintenance_tasks(id,question,state,created_at,updated_at) VALUES('work','Review evidence','working',?,?)").run(now, now)
    const token = (await login('admin', true)).json().data.accessToken
    const data = (await app.inject({ url: '/api/v1/admin/workspace', headers: bearer(token) })).json().data
    expect(data.documents.total).toBe(0)
    expect(data.recent).toEqual([])
    expect(data.operations).toMatchObject({ activeUsers: 2, openMaintenance: 1, unsettledCalls: 0, failedJobs: 0 })
  })
})
