import { createHash, randomUUID } from 'node:crypto'
import type { DB } from '../db/index.js'

export function recordProjectEvent(db: DB, projectId: string, actorId: string, kind: string, resourceId: string) {
  const now = Date.now()
  db.prepare('UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?').run(now, projectId)
  db.prepare('INSERT INTO project_events VALUES (?,?,?,?,?,?)').run(randomUUID(), projectId, actorId, kind, resourceId, now)
}

export function ownedProjects(db: DB, userId: string) {
  const ids = db.prepare('SELECT id FROM projects WHERE owner_id=? AND deleted_at IS NULL ORDER BY id')
    .pluck().all(userId) as string[]
  // 只校验待交接项目集合。项目内的日常编辑不影响交接，后台也无需获取项目内容。
  const version = createHash('sha256').update(JSON.stringify(ids)).digest('hex')
  return { ids, version }
}

/** 调用方已在同一事务内确认项目归属和接手人状态。保留已有成员的加入时间和已读状态。 */
export function transferProjectOwnership(db: DB, projectId: string, actorId: string, newOwnerId: string) {
  db.prepare(`INSERT INTO project_members (project_id,user_id,role,joined_at) VALUES (?,?,'admin',?)
              ON CONFLICT(project_id,user_id) DO UPDATE SET role='admin'`)
    .run(projectId, newOwnerId, Date.now())
  db.prepare('UPDATE projects SET owner_id=? WHERE id=?').run(newOwnerId, projectId)
  recordProjectEvent(db, projectId, actorId, 'owner_transferred', newOwnerId)
}

/** 调用方在同一事务中检查负责人并移除成员。 */
export function removeProjectMember(db: DB, projectId: string, actorId: string, userId: string) {
  db.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(projectId, userId)
  recordProjectEvent(db, projectId, actorId, 'member_removed', userId)
}
