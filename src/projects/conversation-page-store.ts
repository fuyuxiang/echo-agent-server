import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decryptSecret, deriveKey, encryptSecret } from '../crypto.js'
import type { DB } from '../db/index.js'
import type { PageRead } from '../kb/parsers/office.js'

const lifetime = 24 * 60 * 60 * 1000

function location(id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('临时引用无效')
  return join(tmpdir(), 'echo-page-' + id)
}

// Triggered deletes are durable even if the process dies between committing
// the guarded reply and removing its temporary files.
export function cleanPages(db: DB) {
  const retired = db.prepare('SELECT result_id FROM project_echo_retired_pages LIMIT 256').pluck().all() as string[]
  for (const id of retired) {
    try { rmSync(location(id), { force: true }) } catch { continue }
    db.prepare('DELETE FROM project_echo_retired_pages WHERE result_id=?').run(id)
  }
}

export function recoverPages(db: DB, now: number) {
  db.prepare('DELETE FROM project_echo_pages WHERE updated_at<=?').run(now - lifetime)
  db.prepare("UPDATE project_chat_jobs SET status='queued',lease_id=NULL,lease_until=NULL,updated_at=?,page_resumes=page_resumes+1 " +
    "WHERE status='running' AND target_id='echo' AND lease_until<=? AND page_resumes<2 " +
    'AND EXISTS (SELECT 1 FROM project_echo_pages WHERE job_id=project_chat_jobs.id)').run(now, now)
}

export type AnalysisJob = { jobId: string; leaseId: string; question: string; full: boolean; modelId?: string | null; grantRevision?: string }

export function pageJournal(db: DB, master: string, job: AnalysisJob,
  input: { messageId: string; revision: number; fileId: string }, check: () => void): PageRead {
  const live = () => {
    check()
    if (!db.prepare("SELECT 1 FROM project_chat_jobs j JOIN project_chat_files f ON f.id=? " +
      "JOIN project_chat_messages m ON m.id=f.message_id AND m.project_id=j.project_id AND m.revision=? AND m.withdrawn_at IS NULL " +
      "WHERE j.id=? AND j.status='running' AND j.lease_id=? AND j.lease_until>? AND m.id=?")
      .get(input.fileId, input.revision, job.jobId, job.leaseId, Date.now(), input.messageId)) throw new Error('文件租约已失效')
  }
  const version = job.grantRevision ? 2 : 1
  const stageKey = (stage: string) => job.grantRevision ? job.grantRevision + ':' + stage : stage
  const row = 'job_id=? AND file_id=? AND revision=? AND version=? AND page=? AND stage=?'
  const process: PageRead = async (page, stage, read) => {
    live()
    const args = [job.jobId, input.fileId, input.revision, version, page, stageKey(stage)]
    const key = deriveKey(JSON.stringify([master, 'echo-page-v' + version, job.jobId, input.fileId, input.revision, page, stageKey(stage)]))
    const cached = db.prepare("SELECT result_id FROM project_echo_pages WHERE status='read' AND " + row)
      .pluck().get(...args) as string | undefined
    if (cached) {
      try { return decryptSecret(readFileSync(location(cached), 'utf8'), key) } catch { /* missing or invalid: re-read */ }
    }
    const id = randomUUID()
    db.transaction(() => {
      live()
      if (version === 2 && db.prepare('SELECT 1 FROM project_echo_pages WHERE ' + row).get(...args)) {
        throw new Error('上次请求状态未确认，未重复发送')
      }
      db.prepare('DELETE FROM project_echo_pages WHERE ' + row).run(...args)
      db.prepare("INSERT INTO project_echo_pages(job_id,file_id,revision,version,page,stage,message_id,status,result_id,updated_at) " +
        "VALUES (?,?,?,?,?,?,?,'running',?,?)").run(...args, input.messageId, id, Date.now())
    }).immediate()
    const value = await read()
    live()
    if (value) writeFileSync(location(id), encryptSecret(value, key), { mode: 0o600, flag: 'wx' })
    try {
      db.transaction(() => {
        live()
        if (!db.prepare('UPDATE project_echo_pages SET status=?,updated_at=? WHERE result_id=? AND ' + row)
          .run(value ? 'read' : 'failed', Date.now(), id, ...args).changes) throw new Error('文件已失效')
        db.prepare("UPDATE project_chat_jobs SET lease_until=? WHERE id=? AND lease_id=?")
          .run(Date.now() + 300_000, job.jobId, job.leaseId)
      }).immediate()
      return value
    } catch (error) {
      rmSync(location(id), { force: true })
      throw error
    }
  }
  process.record = pages => {
    db.transaction(() => {
      live()
      const record = db.prepare("INSERT OR REPLACE INTO project_echo_pages(job_id,file_id,revision,page,stage,version,message_id,status,updated_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?)")
      for (const page of pages) {
        record.run(job.jobId, input.fileId, input.revision, page.page, stageKey('structure'), version, input.messageId, page.status, Date.now())
      }
    }).immediate()
  }
  return process
}
