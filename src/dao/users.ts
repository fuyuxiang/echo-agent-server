import { randomUUID } from 'node:crypto'
import type { DB } from '../db/index.js'
import { hashPassword } from '../crypto.js'
import { revokeAllUserTokens } from '../auth/jwt.js'
import { ownedProjects, removeProjectMember, transferProjectOwnership } from './projects.js'

export interface UserRow {
  id: string
  username: string
  displayName: string
  email: string | null
  role: 'admin' | 'curator' | 'member'
  status: 'active' | 'disabled'
  clearance: number
  departmentId: string | null
  tokenVersion: number
  createdAt: number
  lastSeenAt: number | null
}

const SELECT = `
  id, username, display_name AS displayName, email, role, status,
  clearance, token_version AS tokenVersion, created_at AS createdAt,
  department_id AS departmentId, last_seen_at AS lastSeenAt
`

export function findByUsername(db: DB, username: string): (UserRow & { passwordHash: string }) | undefined {
  return db
    .prepare(`SELECT ${SELECT}, password_hash AS passwordHash FROM users WHERE username = ? AND deleted_at IS NULL`)
    .get(username) as (UserRow & { passwordHash: string }) | undefined
}

export function findById(db: DB, id: string): UserRow | undefined {
  return db.prepare(`SELECT ${SELECT} FROM users WHERE id = ? AND deleted_at IS NULL`).get(id) as UserRow | undefined
}

export function listUsers(db: DB): UserRow[] {
  return db.prepare(`SELECT ${SELECT} FROM users WHERE deleted_at IS NULL ORDER BY created_at`).all() as UserRow[]
}

export function countUsers(db: DB): number {
  const r = db.prepare('SELECT COUNT(*) AS n FROM users WHERE deleted_at IS NULL').get() as { n: number }
  return r.n
}

export interface CreateUserInput {
  username: string
  password: string
  displayName?: string
  email?: string
  role?: UserRow['role']
  clearance?: number
  departmentId?: string | null
  groupIds?: string[]
}

export async function createUser(db: DB, input: CreateUserInput): Promise<UserRow> {
  return createUserWithPasswordHash(db, input, await hashPassword(input.password))
}

export function createUserWithPasswordHash(db: DB, input: Omit<CreateUserInput, 'password'>, hash: string): UserRow {
  const id = randomUUID()
  const now = Date.now()

  return db.transaction(() => {
    const user = db.prepare(
      `INSERT INTO users (id, username, display_name, email, password_hash,
                          role, status, clearance, token_version, created_at, department_id)
       VALUES (?,?,?,?,?,?,'active',?,1,?,?) RETURNING ${SELECT}`
    ).get(
      id,
      input.username,
      input.displayName ?? input.username,
      input.email ?? null,
      hash,
      input.role ?? 'member',
      input.clearance ?? 0,
      now,
      input.departmentId || null
    ) as UserRow
    // 每个服务端用户都有且只有一个个人云 Scope。物理 kind 仍为 team
    // （兼容 001 的 CHECK），v_effective_scopes 对外呈现 personal。
    const personalScopeId = `personal-${id}`
    db.prepare(
      "INSERT INTO scopes (id, kind, group_id, name) VALUES (?, 'team', NULL, ?)"
    ).run(personalScopeId, '我的空间')
    db.prepare(
      'INSERT INTO personal_scope_owners (scope_id, user_id) VALUES (?,?)'
    ).run(personalScopeId, id)
    for (const gid of input.groupIds ?? []) {
      db.prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?,?)').run(id, gid)
    }
    return user
  })()
}

export interface UpdateUserInput {
  departmentId?: string | null
  displayName?: string
  email?: string | null
  role?: UserRow['role']
  status?: UserRow['status']
  clearance?: number
}

/**
 * 更新用户。任何影响权限的字段变动都递增 token_version —— 否则降权/禁用
 * 要等到 access token 过期才生效。
 */
export function updateUser(db: DB, id: string, input: UpdateUserInput): UserRow | undefined {
  const sets: string[] = []
  const params: unknown[] = []

  if (input.departmentId !== undefined) { sets.push('department_id = ?'); params.push(input.departmentId) }
  if (input.displayName !== undefined) { sets.push('display_name = ?'); params.push(input.displayName) }
  if (input.email !== undefined) { sets.push('email = ?'); params.push(input.email) }
  if (input.role !== undefined) { sets.push('role = ?'); params.push(input.role) }
  if (input.status !== undefined) { sets.push('status = ?'); params.push(input.status) }
  if (input.clearance !== undefined) { sets.push('clearance = ?'); params.push(input.clearance) }
  if (sets.length === 0) return findById(db, id)

  const privilegeChanged =
    input.role !== undefined || input.status !== undefined || input.clearance !== undefined
  if (privilegeChanged) sets.push('token_version = token_version + 1')

  db.transaction(() => {
    db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND deleted_at IS NULL`).run(...params, id)
    if (privilegeChanged) {
      db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(id)
    }
  })()

  return findById(db, id)
}

export function previewUserDeletion(db: DB, id: string, actorId: string) {
  if (!findById(db, id)) return undefined
  const { ids, version } = ownedProjects(db, id)
  const candidates = ids.length ? db.prepare(`
    SELECT id, username, display_name AS displayName FROM users
    WHERE id <> ? AND status = 'active' AND deleted_at IS NULL
    ORDER BY (id = ?) DESC, display_name, username`).all(id, actorId) : []
  return { ownedProjectCount: ids.length, projectVersion: version, candidates }
}

type ProjectTransfer = { transferToUserId: string; projectVersion: string }

export function deleteUser(db: DB, id: string, actorId: string, transfer?: ProjectTransfer) {
  return db.transaction(() => {
    const user = findById(db, id)
    if (!user) return 'missing'
    if (id === actorId) return 'self'
    const projects = ownedProjects(db, id)
    if (projects.ids.length && !transfer) return 'transfer_required'
    if (transfer) {
      if (!projects.ids.length || projects.version !== transfer.projectVersion) return 'projects_changed'
      const next = findById(db, transfer.transferToUserId)
      if (!next || next.id === id || next.status !== 'active') return 'invalid_successor'
      for (const projectId of projects.ids) transferProjectOwnership(db, projectId, actorId, next.id)
    }

    // 释放登录名，保留原 ID 和显示名用于历史归属。同名新账号会创建新的个人空间。
    db.prepare(`UPDATE users SET deleted_at = ?, status = 'disabled', username = ?,
                password_hash = '', email = NULL, department_id = NULL WHERE id = ?`)
      .run(Date.now(), `deleted-${randomUUID()}`, id)
    revokeAllUserTokens(db, id)
    db.prepare('DELETE FROM user_groups WHERE user_id = ?').run(id)
    db.prepare(`DELETE FROM quota_rules WHERE (target_type = 'user' AND target_id = ?)
                OR (target_type = 'key' AND target_id IN (SELECT id FROM api_keys WHERE user_id = ?))`).run(id, id)
    const memberships = db.prepare(`SELECT p.id FROM projects p JOIN project_members m ON m.project_id = p.id
                                    WHERE m.user_id = ? AND p.deleted_at IS NULL`).all(id) as { id: string }[]
    for (const project of memberships) removeProjectMember(db, project.id, actorId, id)
    return {
      username: user.username,
      ...(transfer && { transferToUserId: transfer.transferToUserId, transferredProjectCount: projects.ids.length }),
    }
  }).immediate()
}

export async function changePassword(db: DB, id: string, newPassword: string): Promise<boolean> {
  const hash = await hashPassword(newPassword)
  return db.transaction(() => {
    const result = db.prepare(
      'UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ? AND deleted_at IS NULL'
    ).run(hash, id)
    if (!result.changes) return false
    // 改密码等于登出所有设备。
    db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(id)
    return true
  })()
}

export function setUserGroups(db: DB, userId: string, groupIds: string[]): void {
  db.transaction(() => {
    db.prepare('DELETE FROM user_groups WHERE user_id = ?').run(userId)
    for (const gid of groupIds) {
      db.prepare('INSERT OR IGNORE INTO user_groups (user_id, group_id) VALUES (?,?)').run(userId, gid)
    }
    // 分组变动即可见范围变动。虽然 scope 是实时算的,但 refresh token
    // 一并作废可以让客户端及早感知需要重新同步缓存。
    db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(userId)
  })()
}

export function getUserGroups(db: DB, userId: string): { id: string; name: string }[] {
  return db
    .prepare(
      `SELECT g.id, g.name FROM groups g
         JOIN user_groups ug ON ug.group_id = g.id
        WHERE ug.user_id = ? ORDER BY g.name`
    )
    .all(userId) as { id: string; name: string }[]
}

export function touchLastSeen(db: DB, userId: string): void {
  db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(Date.now(), userId)
}
