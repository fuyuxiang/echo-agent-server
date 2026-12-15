import { randomUUID } from 'node:crypto'
import type { DB } from '../db/index.js'

export function recordProjectEvent(db: DB, projectId: string, actorId: string, kind: string, resourceId: string) {
  const now = Date.now()
  db.prepare('UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?').run(now, projectId)
  db.prepare('INSERT INTO project_events VALUES (?,?,?,?,?,?)').run(randomUUID(), projectId, actorId, kind, resourceId, now)
}

/** 调用方在同一事务中检查负责人并移除成员。 */
export function removeProjectMember(db: DB, projectId: string, actorId: string, userId: string) {
  db.prepare('DELETE FROM project_members WHERE project_id=? AND user_id=?').run(projectId, userId)
  recordProjectEvent(db, projectId, actorId, 'member_removed', userId)
}
