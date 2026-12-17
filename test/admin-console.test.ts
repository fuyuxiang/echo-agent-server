import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import ExcelJS from 'exceljs'
import { buildApp } from '../src/app.js'
import { openDb, type DB } from '../src/db/index.js'
import { createUser, findByUsername, getUserGroups } from '../src/dao/users.js'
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

describe('从 Excel 导入成员', () => {
  const header = ['部门', '姓名', '姓名全拼']
  async function upload(token: string, sheets: string[][][]) {
    const workbook = new ExcelJS.Workbook()
    sheets.forEach((rows, index) => workbook.addWorksheet(`成员 ${index + 1}`).addRows(rows))
    const boundary = 'echo-member-import'
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="members.xlsx"\r\n\r\n`),
      Buffer.from(await workbook.xlsx.writeBuffer()),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    return app.inject({ method: 'POST', url: '/api/v1/admin/users/import', payload,
      headers: { ...bearer(token), 'content-type': `multipart/form-data; boundary=${boundary}` } })
  }

  it('按顺序设置主归属，累加知识权限，并只为新账号设置初始密码', async () => {
    const { accessToken } = (await login('admin', true)).json().data
    const existingGroup = (await app.inject({ method: 'POST', url: '/api/v1/admin/groups',
      headers: bearer(accessToken), payload: { name: '原部门' } })).json().data
    const existing = await createUser(db, { username: 'lisi', displayName: '李四', password,
      departmentId: existingGroup.id, groupIds: [existingGroup.id] })
    const unassigned = await createUser(db, { username: 'wangwu', displayName: '王五', password })
    const rows = [
      [header, ['研发', '张三', 'zhangsan'], ['产品', '李四', 'lisi'], ['研发', '张三', 'zhangsan']],
      [['产品', '张三', 'ZHANGSAN'], ['产品', '王五', 'wangwu']],
    ]
    const first = await upload(accessToken, rows)
    expect(first.json().data).toEqual({ rows: 5, createdMembers: 1, updatedMembers: 2, unchangedMembers: 0, createdGroups: 2 })
    const zhang = findByUsername(db, 'zhangsan')!
    const groups = (await app.inject({ url: '/api/v1/admin/groups', headers: bearer(accessToken) })).json().data as Array<{
      id: string; name: string; scopeId: string;
    }>
    expect(zhang.departmentId).toBe(groups.find(group => group.name === '研发')?.id)
    expect(findByUsername(db, 'lisi')?.departmentId).toBe(existingGroup.id)
    expect(findByUsername(db, 'wangwu')).toMatchObject({ id: unassigned.id, departmentId: groups.find(group => group.name === '产品')?.id })
    expect(getUserGroups(db, existing.id).map(group => group.name)).toEqual(['产品', '原部门'])
    const zhangLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login',
      payload: { username: 'zhangsan', password: 'zhangsan@Bonc' } })
    expect(zhangLogin.statusCode).toBe(200)
    expect(zhangLogin.json().data.user).toMatchObject({ displayName: '张三', role: 'member', clearance: 0,
      scopes: expect.arrayContaining(groups.filter(group => group.name !== '原部门').map(group => group.scopeId)) })
    expect((await login('lisi')).statusCode).toBe(200)

    const second = await upload(accessToken, [[['财务', '张三', 'zhangsan'], ['产品', '张三', 'zhangsan']]])
    expect(second.json().data).toEqual({ rows: 2, createdMembers: 0, updatedMembers: 1, unchangedMembers: 0, createdGroups: 1 })
    expect(findByUsername(db, 'zhangsan')).toMatchObject({ id: zhang.id, departmentId: zhang.departmentId, passwordHash: zhang.passwordHash })
    expect(getUserGroups(db, zhang.id).map(group => group.name)).toEqual(['产品', '研发', '财务'])
    expect((await upload(accessToken, rows)).json().data).toMatchObject({ unchangedMembers: 3, createdMembers: 0, updatedMembers: 0 })
  })

  it('禁止普通成员导入，指出格式和重名冲突的行，并整批保留原状', async () => {
    const { accessToken } = (await login('admin', true)).json().data
    const member = (await login('member')).json().data
    const valid = ['研发', '张三', 'zhangsan']
    expect((await upload(member.accessToken, [[header, valid]])).statusCode).toBe(403)
    const malformed = await upload(accessToken, [[header, valid, ['销售', '李四']]])
    expect(malformed.statusCode).toBe(400)
    expect(malformed.json().msg).toContain('第 3 行')
    const duplicate = await upload(accessToken, [[valid], [['销售', '章三', 'zhangsan']]])
    expect(duplicate.statusCode).toBe(409)
    expect(duplicate.json().msg).toContain('「成员 2」第 1 行')
    const collision = await upload(accessToken, [[valid, ['销售', '其他人', 'member']]])
    expect(collision.statusCode).toBe(409)
    expect(collision.json().msg).toContain('现有账号')
    expect(db.prepare('SELECT name FROM groups').all()).toEqual([])
    expect(findByUsername(db, 'zhangsan')).toBeUndefined()
  })

  it('并发导入同一账号时保留首次写入的部门并合并权限', async () => {
    const { accessToken } = (await login('admin', true)).json().data
    const results = await Promise.all(['研发', '财务'].map(dept => upload(accessToken, [[[dept, '赵六', 'zhaoliu']]])))
    expect(results.map(response => response.statusCode)).toEqual([200, 200])
    const created = results.findIndex(response => response.json().data.createdMembers === 1)
    expect(created).toBeGreaterThanOrEqual(0)
    expect(results[1 - created].json().data.updatedMembers).toBe(1)
    const zhao = findByUsername(db, 'zhaoliu')!
    const groups = getUserGroups(db, zhao.id)
    expect(groups.map(group => group.name)).toEqual(['研发', '财务'])
    expect(zhao.departmentId).toBe(groups[created].id)
  })
})

describe('删除组织成员', () => {
  it('仅允许管理员删除其他成员，项目负责人需要选择接手人，已删除的项目不参与交接', async () => {
    const admin = (await login('admin', true)).json().data
    const member = (await login('member')).json().data
    const remove = (id: string, token = admin.accessToken) =>
      app.inject({ method: 'DELETE', url: `/api/v1/admin/users/${id}`, headers: bearer(token) })
    expect((await remove(admin.user.id, member.accessToken)).statusCode).toBe(403)
    expect((await remove(admin.user.id)).statusCode).toBe(400)
    expect((await remove('missing')).statusCode).toBe(404)

    const headers = bearer(member.accessToken)
    const project = (await app.inject({ method: 'POST', url: '/api/v1/projects', headers, payload: { name: '协作项目' } })).json().data
    const previewUrl = `/api/v1/admin/users/${member.user.id}/deletion-preview`
    expect((await app.inject({ url: previewUrl, headers })).statusCode).toBe(403)
    const blocked = await remove(member.user.id)
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().msg).toContain('项目负责人')
    const url = `/api/v1/projects/${project.id}`
    expect((await app.inject({ url, headers })).statusCode).toBe(200)
    expect((await app.inject({ url, method: 'DELETE', headers, payload: { expectedRevision: project.revision } })).statusCode).toBe(200)
    expect((await app.inject({ url: previewUrl, headers: bearer(admin.accessToken) })).json().data)
      .toMatchObject({ ownedProjectCount: 0, candidates: [] })
    expect((await remove(member.user.id)).statusCode).toBe(200)
    expect((await app.inject({ url: previewUrl, headers: bearer(admin.accessToken) })).statusCode).toBe(404)
  })

  it('管理员可接手已禁用成员的全部项目，保留成员加入时间、项目内容和历史', async () => {
    const admin = (await login('admin', true)).json().data
    const member = (await login('member')).json().data
    const headers = bearer(admin.accessToken)
    const owner = bearer(member.accessToken)
    const create = async (name: string) => (await app.inject({
      method: 'POST', url: '/api/v1/projects', headers: owner, payload: { name },
    })).json().data
    const first = await create('原来是只读成员')
    const second = await create('原来没有权限')
    const invited = (await app.inject({
      method: 'POST', url: `/api/v1/projects/${first.id}/members`, headers: owner,
      payload: { username: 'admin', role: 'viewer' },
    })).json().data
    const joinedAt = invited.members.find((m: { userId: string }) => m.userId === admin.user.id).joinedAt
    const comment = await app.inject({
      method: 'POST', url: `/api/v1/projects/${second.id}/comments`, headers: owner,
      payload: { content: '交接前的项目记录', clientRequestId: crypto.randomUUID() },
    })
    expect(comment.statusCode).toBe(200)
    const url = `/api/v1/admin/users/${member.user.id}`
    expect((await app.inject({ method: 'PATCH', url, headers, payload: { status: 'disabled' } })).statusCode).toBe(200)
    const preview = (await app.inject({ url: `${url}/deletion-preview`, headers })).json().data
    expect(preview.ownedProjectCount).toBe(2)
    expect(preview.candidates).toEqual([{ id: admin.user.id, username: 'admin', displayName: 'admin' }])
    const payload = { transferToUserId: admin.user.id, projectVersion: preview.projectVersion }
    expect((await app.inject({ method: 'DELETE', url, headers, payload })).statusCode).toBe(200)
    for (const p of [first, second]) {
      const projectUrl = `/api/v1/projects/${p.id}`
      const snapshot = (await app.inject({ url: projectUrl, headers })).json().data
      expect(snapshot).toMatchObject({
        ownerId: admin.user.id, scopeId: p.scopeId, role: 'admin', revision: p.revision + 3,
        members: [{ userId: admin.user.id, role: 'admin' }],
      })
      if (p === first) expect(snapshot.members[0].joinedAt).toBe(joinedAt)
      else expect(snapshot.comments).toMatchObject([{ actorName: 'member', content: '交接前的项目记录' }])
      expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'owner_transferred', resourceId: admin.user.id }))
      expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'member_removed', resourceId: member.user.id }))
      expect((await app.inject({ method: 'DELETE', url: `${projectUrl}/members/${admin.user.id}`, headers })).statusCode).toBe(409)
    }
    expect(db.prepare("SELECT detail FROM audit_logs WHERE target=? AND json_extract(detail,'$.deleted')").pluck().get(member.user.id))
      .toContain(`"transferToUserId":"${admin.user.id}"`)
    expect(db.prepare('SELECT 1 FROM v_user_scopes WHERE user_id=? AND scope_id=?').get(admin.user.id, `personal-${member.user.id}`)).toBeUndefined()
    expect(db.pragma('foreign_key_check')).toEqual([])
  })

  it('项目集合变化或接手人不可用时不删除，重新选择后可交给普通成员', async () => {
    const admin = (await login('admin', true)).json().data
    const member = (await login('member')).json().data
    const next = await createUser(db, { username: 'next', password })
    const headers = bearer(admin.accessToken)
    const owner = bearer(member.accessToken)
    const url = `/api/v1/admin/users/${member.user.id}`
    const preview = async () => (await app.inject({ url: `${url}/deletion-preview`, headers })).json().data
    const remove = (transferToUserId: string, projectVersion: string) =>
      app.inject({ method: 'DELETE', url, headers, payload: { transferToUserId, projectVersion } })
    const create = async () => (await app.inject({
      method: 'POST', url: '/api/v1/projects', headers: owner, payload: { name: '测试项目' },
    })).json().data
    const first = await create()
    const old = await preview()
    const second = await create()
    expect((await remove(next.id, old.projectVersion)).statusCode).toBe(409)
    const { projectVersion } = await preview()
    db.prepare("UPDATE users SET status='disabled' WHERE id=?").run(next.id)
    expect((await preview()).candidates.map((u: { id: string }) => u.id)).toEqual([admin.user.id])
    for (const id of [member.user.id, next.id, 'missing']) {
      expect((await remove(id, projectVersion)).statusCode).toBe(409)
    }
    db.prepare("UPDATE users SET status='active' WHERE id=?").run(next.id)
    db.exec(`CREATE TRIGGER fail_deletion BEFORE UPDATE OF deleted_at ON users BEGIN SELECT RAISE(ABORT, 'rollback'); END`)
    expect((await remove(next.id, projectVersion)).statusCode).toBe(500)
    db.exec('DROP TRIGGER fail_deletion')
    expect(db.prepare('SELECT id FROM projects WHERE owner_id=? AND revision=1').pluck().all(member.user.id).sort())
      .toEqual([first.id, second.id].sort())
    expect(db.prepare('SELECT 1 FROM project_members WHERE user_id=?').get(next.id)).toBeUndefined()
    expect(db.prepare('SELECT 1 FROM project_events').get()).toBeUndefined()
    expect((await app.inject({ url: '/api/v1/me', headers: owner })).statusCode).toBe(200)
    expect((await remove(next.id, projectVersion)).statusCode).toBe(200)
    expect((await app.inject({ url: '/api/v1/me', headers: owner })).statusCode).toBe(401)
    const successor = (await login('next')).json().data
    expect(successor.user.role).toBe('member')
    expect((await app.inject({ url: '/api/v1/projects', headers: bearer(successor.accessToken) })).json().data)
      .toMatchObject([{ ownerId: next.id, role: 'admin' }, { ownerId: next.id, role: 'admin' }])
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
    const usage = (await app.inject({ url: '/api/v1/usage', headers })).json().data
    expect(usage.rankings).toEqual([])
    expect(usage.summary).toMatchObject({ calls: 1, totalTokens: 123 })
    expect(usage.items).toMatchObject([{ userId: id, displayName: '小林', totalTokens: 123 }])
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
