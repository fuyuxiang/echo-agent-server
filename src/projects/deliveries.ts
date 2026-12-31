import { createHash, randomUUID } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { z } from 'zod'
import { canDownloadDocument, loadAccessContext } from '../auth/scopes.js'
import { createDocumentFamily } from '../dao/documents.js'
import type { DB } from '../db/index.js'
import { sourceCapabilityError } from '../kb/ingest/capabilities.js'

import { enqueueIngest } from '../kb/ingest/worker.js'
import { scanDocument } from '../security/content-scanner.js'
import { assignmentFields, assignmentVisible, postTaskProgress } from './assignments.js'
import { projectAudienceClearance } from './conversation-settings.js'
import { assertTaskReady } from './execution.js'
import { projectSourceType, ProjectError, type Project, type ProjectServices, type Role } from './services.js'

const uuid = z.string().uuid()
const command = z.object({
  expectedRevision: z.number().int().positive(),
  clientRequestId: z.string().max(128).regex(/^[A-Za-z0-9_:-]+$/)
}).strict()
const note = z.string().trim().max(2000).default('')
const submit = command.extend({ documentId: uuid.optional(), note })
const review = command.extend({ decision: z.enum(['accepted','returned']), note })
type Command = z.infer<typeof command>
type Task = { assigneeId: string | null; status: string; revision: number; sourceId: string | null }
type Delivery = {
  id: string; version: number; status: 'submitted' | 'accepted' | 'returned' | 'published'
  title: string; byteSize: number; hash: string; key: string | null; documentId: string | null
  submitterId: string; reviewerId: string | null; submittedAt: number; note: string
  reviewedBy: string | null; reviewedAt: number | null; reviewNote: string; publishedAt: number | null; messageId: string | null
}
type Context = { s: ProjectServices; project: Project & {role: Role}; taskId: string; actor: string; task: Task }
type Upload = { title: string; data: Buffer; hash: string }
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const rows = `SELECT id,version,status,title,byte_size AS byteSize,content_hash AS hash,private_key AS key,document_id AS documentId,
  submitter_id AS submitterId,reviewer_id AS reviewerId,submitted_at AS submittedAt,note,
  reviewed_by AS reviewedBy,reviewed_at AS reviewedAt,review_note AS reviewNote,published_at AS publishedAt,message_id AS messageId
  FROM project_deliveries WHERE project_id=? AND task_id=?`

function context(s: ProjectServices, req: FastifyRequest, write = true): Context {
  const actor = s.actor(req), project = s.project(s.pid(req), actor, write)
  const { taskId } = z.object({ taskId: uuid }).parse(req.params)
  const task = s.db.prepare(`SELECT assignee_id AS assigneeId,status,revision,source_message_id AS sourceId
    FROM project_tasks WHERE project_id=? AND id=?`).get(project.id,taskId) as Task | undefined
  if (!task || !assignmentVisible(s,project,taskId)) throw new ProjectError(404,'任务不存在或已不可见')
  return { s, project, actor, taskId, task }
}

function memberRole(db: DB, projectId: string, user: string) {
  return db.prepare(`SELECT m.role FROM project_members m JOIN users u ON u.id=m.user_id
    WHERE m.project_id=? AND m.user_id=? AND u.status='active'`)
    .pluck().get(projectId,user) as Role | undefined
}

function reviewer(row: Delivery, actor: string, role: Role) {
  return row.reviewerId ? row.reviewerId === actor && role !== 'viewer' : role === 'admin'
}

// Deliberately project the public fields, including after publication. Notes stay private.
function present(db: DB, row: Delivery, actor: string, role: Role) {
  const participant = role !== 'viewer' && (actor === row.submitterId || reviewer(row,actor,role))
  if (!participant && row.status !== 'published') return
  if (row.documentId && !canDownloadDocument(db,loadAccessContext(db,actor),row.documentId)) return
  return {
    id: row.id, title: row.title, version: row.version, status: row.status, byteSize: row.byteSize,
    submitterId: row.submitterId, submittedAt: row.submittedAt, reviewerId: row.reviewerId,
    documentId: row.documentId ?? undefined, publishedAt: row.publishedAt ?? undefined, messageId: row.messageId ?? undefined,
    reviewedAt: row.reviewedAt ?? undefined, reviewedBy: row.reviewedBy ?? undefined,
    ...(participant && { note: row.note, reviewNote: row.reviewNote })
  }
}

export function deliveryFields(db: DB, projectId: string, taskId: string, actorId: string) {
  const history = db.prepare(rows + ' ORDER BY version DESC').all(projectId,taskId) as Delivery[]
  const role = history.length && memberRole(db,projectId,actorId)
  if (!role) return {}
  const deliveries = history.map(row => present(db,row,actorId,role)).filter(row => !!row)
  return {
    deliveryStatus: history[0].status,
    delivery: deliveries.find(row => row.id === history[0].id),
    deliveries: deliveries.length ? deliveries : undefined
  }
}

export function hasDeliveries(db: DB, projectId: string, taskId: string): boolean {
  return !!db.prepare('SELECT 1 FROM project_deliveries WHERE project_id=? AND task_id=?').get(projectId,taskId)
}

const currentDocument = `SELECT d.id,d.title,d.version,d.content_hash AS hash,d.storage_key AS key,d.byte_size AS byteSize
  FROM documents d JOIN document_families f ON f.id=d.family_id JOIN projects p ON p.scope_id=d.scope_id
  WHERE p.id=? AND p.deleted_at IS NULL AND d.sensitivity<=? AND f.state='active'
  AND d.status='ready' AND f.current_document_id=d.id
  AND NOT EXISTS (SELECT 1 FROM documents newer WHERE newer.family_id=d.family_id AND newer.status!='archived' AND newer.version>d.version)`

export function publishedDelivery(db: DB, projectId: string, taskId: string) {
  const file = db.prepare(`SELECT document_id,content_hash FROM project_deliveries
    WHERE project_id=? AND task_id=? AND status='published'`).get(projectId,taskId) as
      { document_id: string; content_hash: string } | undefined
  if (!file) return
  const doc = db.prepare(currentDocument + ' AND d.id=? AND d.content_hash=?')
    .get(projectId,projectAudienceClearance(db,projectId),file.document_id,file.content_hash) as
      { id: string; title: string; version: number } | undefined
  return doc && { id:doc.id, title:doc.title, version:doc.version }
}

function sharedFile({ s, project, actor }: Context, id: string) {
  const doc = s.db.prepare(currentDocument + ' AND d.id=?')
    .get(project.id,projectAudienceClearance(s.db,project.id),id) as
      { title: string; key: string; byteSize: number; hash: string } | undefined
  if (!doc || !canDownloadDocument(s.db,loadAccessContext(s.db,actor),id)) {
    throw new ProjectError(409,'项目文档尚未就绪、已更新或不可见，请核对版本')
  }
  return doc
}

function read(ctx: Context, id: string) {
  const {s,project,actor,taskId} = ctx
  const row = s.db.prepare(rows + ' AND id=?').get(project.id,taskId,id) as Delivery | undefined
  const delivery = row && present(s.db,row,actor,project.role)
  if (!row || !delivery) throw new ProjectError(404,'交付文件不存在或已不可见')
  return { row, delivery }
}

async function bytes(ctx: Context, row: Delivery) {
  const { s,project } = ctx
  const key = row.documentId
    ? s.db.prepare('SELECT storage_key FROM documents WHERE id=? AND scope_id=? AND content_hash=?')
      .pluck().get(row.documentId,project.scopeId,row.hash) as string | undefined
    : row.key
  if (!key) throw new ProjectError(409,'交付文件已变更')
  const data = await s.app.deps.storage.get(key).catch(() => { throw new ProjectError(409,'交付文件暂不可用') })
  if (data.length !== row.byteSize || digest(data) !== row.hash) throw new ProjectError(409,'交付内容已变更，请重新核对')
  return data
}

type Action = Command & (
  | { status:'submitted'; note:string; documentId?:string; file?:Upload }
  | { status:'returned'|'accepted'; note:string; id:string }
  | { status:'published'; id:string }
)

async function submission(req: FastifyRequest): Promise<Action> {
  let file: Upload | undefined, body = req.body
  if (req.isMultipart()) {
    const fields: Record<string,string> = Object.create(null)
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        if (file || part.fieldname !== 'file') {
          part.file.resume()
          throw new ProjectError(400,'每次提交仅支持一个文件')
        }
        const data = await part.toBuffer()
        if (part.file.truncated) throw new ProjectError(413,'文件超出上传限制')
        const title = z.string().trim().min(1).max(255).regex(/^[^/\\\u0000-\u001f]+$/).parse(part.filename)
        if (!data.length) throw new ProjectError(400,'请提交非空文件')
        file = { title, data, hash:digest(data) }
      } else {
        if (part.fieldname in fields || part.valueTruncated || typeof part.value !== 'string') {
          throw new ProjectError(400,'交付字段无效')
        }
        fields[part.fieldname] = part.value
      }
    }
    body = { ...fields, expectedRevision:Number(fields.expectedRevision) }
  }
  const input = submit.parse(body)
  if (!!file === !!input.documentId) throw new ProjectError(400,'请选择一个文件或一份项目文档')
  return { ...input, file, status:'submitted' }
}

async function scan(s: ProjectServices, title: string, data: Buffer) {
  const type = projectSourceType(title)
  if (!type) throw new ProjectError(415,'不支持此文件类型')
  const capability = await sourceCapabilityError(type,s.app.deps,data.length,true)
  if (capability) throw new ProjectError(503,capability)
  if ((await scanDocument(data,type,s.app.deps.cfg)).status !== 'passed') {
    throw new ProjectError(422,'文档技术扫描未通过')
  }
}

function check(ctx: Context, action: Action) {
  const { s,project,taskId,task,actor } = ctx
  if (task.revision !== action.expectedRevision) throw new ProjectError(409,'任务已变更，请刷新后重试')
  const latest = s.db.prepare(rows + ' ORDER BY version DESC LIMIT 1').get(project.id,taskId) as Delivery | undefined
  if (s.db.prepare(`SELECT 1 FROM project_execution_claims WHERE project_id=? AND task_id=? AND expires_at>?`)
    .get(project.id,taskId,Date.now())) throw new ProjectError(409,'任务仍在执行，请等待执行结束')
  if (action.status === 'submitted') {
    if (actor !== task.assigneeId) throw new ProjectError(403,'仅任务负责人可提交成果')
    if (task.status === 'accepted' || (latest && latest.status !== 'returned')) {
      throw new ProjectError(409,'当前成果尚未退回，不能重复提交')
    }
    const reviewerId = assignmentFields(s.db,project.id,taskId).reviewerId
    if (reviewerId) {
      const role = memberRole(s.db,project.id,reviewerId)
      if (!role || role === 'viewer') throw new ProjectError(409,'指定审核人已无审核权限')
    }
    if (action.documentId) sharedFile(ctx,action.documentId)
  } else {
    if (!latest || latest.id !== action.id) throw new ProjectError(409,'请使用当前交付版本')
    const canReview = reviewer(latest,actor,project.role)
    if (action.status === 'published') {
      if (!canReview && latest.submitterId !== actor) throw new ProjectError(403,'仅审核人或提交人可发布')
      if (latest.status !== 'accepted' || task.status !== 'accepted') throw new ProjectError(409,'请先通过审核')
    } else {
      if (!canReview) throw new ProjectError(403,'仅指定审核人可审核')
      if (latest.status !== 'submitted' || task.status !== 'review') throw new ProjectError(409,'该版本已审核')
    }
    if (latest.documentId && action.status !== 'returned') {
      const doc = sharedFile(ctx,latest.documentId)
      if (doc.hash !== latest.hash || doc.title !== latest.title) throw new ProjectError(409,'交付文档已更新')
    }
  }
  if (action.status !== 'returned') assertTaskReady(s,project,taskId)
  return latest
}

function release(ctx: Context, row: Delivery, key: string | undefined, req: FastifyRequest) {
  const { s,project,actor,task,taskId } = ctx
  const { db } = s
  // An already shared source remains a reference to its exact version.
  const documentId = row.documentId ?? randomUUID(), now = Date.now()
  if (!row.documentId) {
    const type = projectSourceType(row.title)
    if (!key || !type) throw new ProjectError(409,'审核文件不可用')
    const familyId = createDocumentFamily(db,{scopeId:project.scopeId,title:row.title,ownerId:actor,now})
    db.prepare(`INSERT INTO documents(id,scope_id,title,source_type,storage_key,content_hash,byte_size,owner_id,family_id,
      version,supersedes_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,NULL,?,?)`)
      .run(documentId,project.scopeId,row.title,type,key,row.hash,row.byteSize,actor,familyId,now,now)
    enqueueIngest(db,documentId)
    s.event(project,actor,'asset_published',documentId)
    s.app.audit(req,'project_asset_publish',documentId,{projectId:project.id,version:1})
  }
  const messageId = s.conversation.postDelivery(project,task.sourceId,taskId,documentId)
  db.prepare(`UPDATE project_deliveries SET status='published',document_id=?,published_by=?,published_at=?,message_id=?
    WHERE id=?`).run(documentId,actor,now,messageId,row.id)
}

function commit(ctx: Context, action: Action, requestHash: string, key: string | undefined, req: FastifyRequest) {
  const { s,project,actor,taskId,task } = ctx
  const { db } = s, now = Date.now()
  const latest = check(ctx,action)
  const id = action.status === 'submitted' ? randomUUID() : action.id
  if (action.status === 'submitted') {
    const file = action.file
    const doc = file ? { title:file.title, byteSize:file.data.length, hash:file.hash } : sharedFile(ctx,action.documentId!)
    const reviewerId = assignmentFields(db,project.id,taskId).reviewerId ?? null
    db.prepare(`INSERT INTO project_deliveries(id,project_id,task_id,version,status,submitter_id,reviewer_id,submitted_at,
      note,title,byte_size,content_hash,private_key,document_id) VALUES(?,?,?,?,'submitted',?,?,?,?,?,?,?,?,?)`)
      .run(id,project.id,taskId,(latest?.version ?? 0)+1,actor,reviewerId,now,action.note,doc.title,
        doc.byteSize,doc.hash,key ?? null,action.documentId ?? null)
  } else if (action.status === 'published') {
    release(ctx,latest!,key,req)
  } else {
    db.prepare('UPDATE project_deliveries SET status=?,reviewed_by=?,reviewed_at=?,review_note=? WHERE id=?')
      .run(action.status,actor,now,action.note,id)
  }
  const next = action.status === 'submitted' ? 'review' : action.status === 'returned' ? 'pending' : 'accepted'
  // Project-wide task notes and events must never contain filenames or private feedback.
  db.prepare(`UPDATE project_tasks SET status=?,revision=revision+1,updated_by=?,updated_at=?,review_note=''
    WHERE project_id=? AND id=?`).run(next,actor,now,project.id,taskId)
  const revision = task.revision + 1
  db.prepare('INSERT INTO project_delivery_requests VALUES (?,?,?,?,?,?)')
    .run(project.id,actor,action.clientRequestId,requestHash,id,revision)
  if (action.status !== 'published') {
    const version = action.status === 'submitted' ? (latest?.version ?? 0)+1 : latest!.version
    const status = { submitted:'已提交，等待验收。', returned:'已退回，请修改后重新提交。', accepted:'已验收，尚未发布。' }
    postTaskProgress(s,project,taskId,`成果 v${version} ${status[action.status]}`)
  }
  s.event(project,actor,`delivery_${action.status}`,taskId)
  return {delivery:read(ctx,id).delivery,revision}
}

async function execute(s: ProjectServices, req: FastifyRequest, action: Action) {
  const ctx = context(s,req)
  const identity = action.status === 'submitted' && action.file
    ? { ...action, file:[action.file.title,action.file.hash] } : action
  const hash = digest(JSON.stringify([ctx.taskId,identity]))
  function receipt(current: Context) {
    const result = s.db.prepare(`SELECT request_hash AS hash,delivery_id AS id,result_revision AS revision
      FROM project_delivery_requests WHERE project_id=? AND actor_id=? AND request_key=?`)
      .get(current.project.id,current.actor,action.clientRequestId) as {hash:string;id:string;revision:number} | undefined
    if (!result) return
    if (result.hash !== hash) throw new ProjectError(409,'该请求已使用，请核对交付版本')
    return {delivery:read(current,result.id).delivery,revision:result.revision}
  }
  const replay = receipt(ctx)
  if (replay) return replay
  const latest = check(ctx,action)
  const { storage } = s.app.deps
  let key: string | undefined
  if (action.status === 'submitted' && action.file) {
    const { title,data } = action.file
    await scan(s,title,data)
    key = await storage.put(data,title.split('.').pop()!,'private/project-deliveries')
  } else if (action.status === 'accepted' || action.status === 'published') {
    const data = await bytes(ctx,latest!)
    if (action.status === 'published' && !latest!.documentId) {
      await scan(s,latest!.title,data)
      key = await storage.put(data,latest!.title.split('.').pop()!,'published/documents')
    }
  }
  // Re-read membership, task, inputs and receipt after all storage I/O under one write lock.
  let stored = false
  try {
    const result = s.db.transaction(() => {
      const current = context(s,req)
      const existing = receipt(current)
      if (existing) return {response:existing,written:false}
      return {response:commit(current,action,hash,key,req),written:true}
    }).immediate()
    stored = result.written
    return result.response
  } finally {
    if (key && !stored) await storage.delete(key)
  }
}

export function registerDeliveries(s: ProjectServices) {
  const path = '/api/v1/projects/:projectId/tasks/:taskId/deliveries'
  const deliveryId = (req: FastifyRequest) => z.object({deliveryId:uuid}).parse(req.params).deliveryId
  s.route('POST',path,async req => {
    context(s,req)
    return execute(s,req,await submission(req))
  })
  s.route('GET',path+'/:deliveryId/file',async req => {
    const ctx = context(s,req,false), id = deliveryId(req)
    const file = await bytes(ctx,read(ctx,id).row)
    read(context(s,req,false),id)
    return file
  })
  s.route('POST',path+'/:deliveryId/reviews',req => {
    const { decision,...input } = review.parse(req.body)
    if (decision === 'returned' && !input.note) throw new ProjectError(400,'请填写退回原因')
    return execute(s,req,{ ...input,status:decision,id:deliveryId(req) })
  })
  s.route('POST',path+'/:deliveryId/publish',req =>
    execute(s,req,{ ...command.parse(req.body),status:'published',id:deliveryId(req) }))
}
