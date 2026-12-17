import { randomUUID } from 'node:crypto'
import type { DB } from '../db/index.js'

export function createGroup(db: DB, input: { name: string; parentId?: string | null; description?: string }) {
  const { name, parentId = null, description = null } = input
  const id = randomUUID()
  const scopeId = randomUUID()
  return db.transaction(() => {
    db.prepare('INSERT INTO groups (id, name, parent_id, description, created_at) VALUES (?,?,?,?,?)')
      .run(id, name, parentId, description, Date.now())
    db.prepare("INSERT INTO scopes (id, kind, group_id, name) VALUES (?, 'team', ?, ?)")
      .run(scopeId, id, name)
    return { id, name, parentId, scopeId }
  })()
}
