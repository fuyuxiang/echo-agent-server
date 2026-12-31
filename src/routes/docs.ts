import { randomUUID, createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { ok, fail } from '../reply.js'
import { requireCurator, type AuthedRequest } from '../auth/jwt.js'
import { loadAccessContext, loadManagementContext, loadDocumentReadContext, canAccessScope, canAccessDocument, canDownloadDocument, canPublishDocument } from '../auth/scopes.js'
import { readDocumentChunks } from '../dao/document-content.js'
import { enqueueIngest } from '../kb/ingest/worker.js'
import { deleteChunks } from '../kb/ingest/indexer.js'
import { sourceTypeFromName, SUPPORTED_EXTENSIONS } from '../kb/ingest/parse.js'
import { archiveFamilyIfCurrent, createDocumentFamily } from '../dao/documents.js'
import { scanDocument } from '../security/content-scanner.js'
import { isProjectScope } from '../projects/document-policy.js'
import { sourceCapabilityError } from '../kb/ingest/capabilities.js'

const ListQuery = z.object({
  scopeId: z.string().optional(),
  status: z.string().optional(),
  q: z.string().optional(),
  stale:z.enum(['true','false']).optional(),
  tag: z.string().optional().describe('按标签精确筛选'),
  view: z.enum(['accessible', 'manage']).default('accessible'),
  page: z.coerce.number().int().min(1).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20)
})

const PatchSchema = z.object({
  ifUnmodifiedSince:z.number().int().optional(),
  title: z.string().trim().min(1).max(500).optional(),
  scopeId: z.string().optional(),
  sensitivity: z.coerce.number().int().min(0).max(2).optional(),
  volatility: z.enum(['stable', 'volatile']).optional(),
  ownerId: z.string().nullable().optional(),
  tags: z.array(z.string()).optional()
})

export function registerDocsRoutes(app: FastifyInstance): void {
  const { db, cfg, storage } = app.deps


  app.get('/api/v1/docs/capabilities',{preHandler:app.authenticate},async(_req,reply)=>{
    const types=await Promise.all(SUPPORTED_EXTENSIONS.map(async ext=>{const type=sourceTypeFromName(`file${ext.startsWith('.')?ext:'.'+ext}`);const reason=type?await sourceCapabilityError(type,app.deps):'不支持';return {extension:ext,sourceType:type,available:!reason,reason}}))
    return reply.send(ok({types,maxUploadBytes:cfg.maxUploadBytes}))
  })
  app.get('/api/v1/docs/:id/versions',{preHandler:app.authenticate},async(req,reply)=>{
    const c=(req as AuthedRequest).claims,ctx=loadManagementContext(db,c.sub,c.role),{id}=req.params as {id:string}
    const doc=db.prepare('SELECT family_id AS familyId,scope_id AS scopeId,sensitivity FROM documents WHERE id=?').get(id) as any
    if(!doc||!ctx.scopeIds.includes(doc.scopeId)||doc.sensitivity>ctx.clearance)return reply.code(404).send(fail(4041,'文档不存在或无权访问'))
    const family=db.prepare('SELECT id,canonical_title AS title,current_document_id AS currentDocumentId,state FROM document_families WHERE id=?').get(doc.familyId)
    const versions=db.prepare(`SELECT id,title,version,status,fail_reason AS failReason,fts_status AS ftsStatus,vector_status AS vectorStatus,index_model_version AS indexModelVersion,created_at AS createdAt,updated_at AS updatedAt,indexed_at AS indexedAt FROM documents WHERE family_id=? AND sensitivity<=? ORDER BY version DESC,created_at DESC`).all(doc.familyId,ctx.clearance)
    const jobs=db.prepare(`SELECT j.id,j.doc_id AS docId,j.stage,j.state,j.attempts,j.last_error AS lastError,j.updated_at AS updatedAt FROM ingest_jobs j JOIN documents d ON d.id=j.doc_id WHERE d.family_id=? AND d.sensitivity<=? ORDER BY j.updated_at DESC LIMIT 100`).all(doc.familyId,ctx.clearance)
    return reply.send(ok({family,versions,jobs}))
  })
  app.post('/api/v1/docs/:id/activate',{preHandler:[app.authenticate,requireCurator]},async(req,reply)=>{
    const p=z.object({currentDocumentId:z.string().nullable(),note:z.string().trim().min(1).max(2000)}).safeParse(req.body)
    if(!p.success)return reply.code(400).send(fail(4001,'请填写当前版本和变更原因'))
    const c=(req as AuthedRequest).claims,ctx=loadManagementContext(db,c.sub,c.role),{id}=req.params as {id:string}
    const doc=db.prepare('SELECT * FROM documents WHERE id=?').get(id) as any
    if(!doc||!ctx.scopeIds.includes(doc.scope_id)||doc.sensitivity>ctx.clearance)return reply.code(404).send(fail(4041,'版本不存在'))
    if(doc.status!=='ready'||doc.fts_status!=='ready')return reply.code(409).send(fail(4091,'只能启用已完成处理的版本'))
    const change=db.prepare(`UPDATE document_families SET current_document_id=?,state='active',updated_at=? WHERE id=? AND current_document_id IS ?`).run(id,Date.now(),doc.family_id,p.data.currentDocumentId)
    if(!change.changes)return reply.code(409).send(fail(4091,'当前版本已变更，请刷新后重试'))
    app.audit(req,'patch',doc.family_id,{activatedVersion:id,note:p.data.note});return reply.send(ok({updated:true}))
  })

  /**
   * 上传。
   *
   * 根目录去重按 (scope_id, content_hash):同一份文件在不同 scope 下是两份
   * 独立文档(可见范围不同),不能合并。
   */
  app.post(
    '/api/v1/docs/upload',
    { preHandler: [app.authenticate, requireCurator] },
    async (req, reply) => {
      const data = await req.file({ limits: { fileSize: cfg.maxUploadBytes } })
      if (!data) return reply.code(400).send(fail(4001, '缺少文件'))

      const fields = data.fields as Record<string, { value?: string } | undefined>
      const scopeId = fields.scopeId?.value
      if (!scopeId) return reply.code(400).send(fail(4001, '缺少 scopeId'))

      const claims = (req as AuthedRequest).claims
      const ctx = loadAccessContext(db, claims.sub)
      const target = db.prepare('SELECT kind, owner_user_id AS ownerUserId FROM v_effective_scopes WHERE id=?')
        .get(scopeId) as { kind: string; ownerUserId: string | null } | undefined
      if (!target || (target.kind === 'personal' && target.ownerUserId !== claims.sub) ||
          (claims.role !== 'admin' && !canAccessScope(ctx, scopeId))) {
        return reply.code(403).send(fail(4032, '无权向该范围上传'))
      }
      if (!canPublishDocument(db,ctx,claims.role,scopeId)) {
        return reply.code(403).send(fail(4032,'当前项目角色不能发布资料'))
      }

      const fileName = data.filename ?? 'untitled'
      const sourceType = sourceTypeFromName(fileName)
      if (!sourceType) {
        return reply
          .code(415)
          .send(fail(4151, `不支持的文件类型,当前支持: ${SUPPORTED_EXTENSIONS.join(' ')}`))
      }
      const capabilityError = await sourceCapabilityError(sourceType, app.deps, undefined, isProjectScope(db, scopeId))
      if (capabilityError) {
        data.file.resume()
        return reply.code(503).send(fail(5033, capabilityError))
      }

      const buf = await data.toBuffer()
      if (data.file.truncated) {
        return reply
          .code(413)
          .send(fail(4131, `文件超过上限 ${Math.floor(cfg.maxUploadBytes / 1048576)}MB`))
      }
      const sizedCapabilityError = await sourceCapabilityError(sourceType, app.deps, buf.length, isProjectScope(db, scopeId))
      if (sizedCapabilityError) return reply.code(503).send(fail(5033, sizedCapabilityError))

      const hash = createHash('sha256').update(buf).digest('hex')
      const existing = db
        .prepare(
          `SELECT d.id,d.status FROM documents d JOIN document_families f ON f.id=d.family_id
            WHERE d.content_hash=? AND d.scope_id=? AND f.folder_id IS NULL AND d.status NOT IN ('archived','failed')`
        )
        .get(hash, scopeId) as { id: string; status: string } | undefined
      if (existing) {
        return reply.send(
          ok({ docId: existing.id, status: existing.status, dedup: true })
        )
      }

      const ext = fileName.slice(fileName.lastIndexOf('.') + 1)
      const quarantineKey = await storage.put(buf, ext, 'quarantine/documents')
      const scanReport = await scanDocument(buf, sourceType, cfg)
      if (scanReport.status !== 'passed') {
        app.audit(req, 'document_scan_failed', undefined, {
          scopeId,
          findingCodes: scanReport.findings.map((item) => item.code)
        })
        await storage.delete(quarantineKey)
        return reply.code(422).send(fail(4221, '文档技术扫描未通过'))
      }
      const storageKey = await storage.move(quarantineKey, 'published/documents')
      const docId = randomUUID()
      const now = Date.now()
      const title = fields.title?.value?.trim() || fileName

      const ownerId = fields.ownerId?.value ?? claims.sub
      db.transaction(() => {
        const familyId = createDocumentFamily(db, { scopeId, title, ownerId, now })
        db.prepare(
          `INSERT INTO documents (id, scope_id, title, source_type, storage_key, content_hash,
                                  byte_size, owner_id, sensitivity, volatility, status,
                                  family_id, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?,?)`
        ).run(
          docId,
          scopeId,
          title,
          sourceType,
          storageKey,
          hash,
          buf.length,
          ownerId,
          Number(fields.sensitivity?.value ?? 0),
          fields.volatility?.value === 'volatile' ? 'volatile' : 'stable',
          familyId,
          now,
          now
        )

        const tags = fields.tags?.value
        if (tags) {
          for (const tag of tags.split(',').map((t) => t.trim()).filter(Boolean)) {
            db.prepare('INSERT OR IGNORE INTO doc_tags (doc_id, tag) VALUES (?,?)').run(docId, tag)
          }
        }
      })()

      enqueueIngest(db, docId)
      app.audit(req, 'upload', docId, { title, scopeId, bytes: buf.length })
      return reply.send(ok({ docId, status: 'pending', dedup: false }))
    }
  )

  app.get('/api/v1/docs', { preHandler: app.authenticate }, async (req, reply) => {
    const parsed = ListQuery.safeParse(req.query ?? {})
    if (!parsed.success) return reply.code(400).send(fail(4001, '查询参数错误'))
    const { scopeId, status, q, tag, page, size, view } = parsed.data

    const claims = (req as AuthedRequest).claims
    const ctx = view === 'manage'
      ? loadManagementContext(db, claims.sub, claims.role)
      : loadAccessContext(db, claims.sub)
    if (ctx.scopeIds.length === 0) return reply.send(ok({ items: [], total: 0, page, size }))

    // 列表同样受 scope 与密级限制 —— 否则可以从标题里推断出机密文档的存在。
    const where: string[] = [
      `d.scope_id IN (${ctx.scopeIds.map(() => '?').join(',')})`,
      'd.sensitivity <= ?',
      status==='archived'?"f.state = 'archived'":"f.state = 'active'",
      status ? "(d.status != 'ready' OR f.current_document_id = d.id)" : "d.id=(SELECT latest.id FROM documents latest WHERE latest.family_id=f.id AND latest.status!='archived' ORDER BY latest.version DESC, latest.created_at DESC,latest.id DESC LIMIT 1)"
    ]
    const params: unknown[] = [...ctx.scopeIds, ctx.clearance]
    if (view === 'manage' && claims.role === 'admin') {
      where.push("d.scope_id IN (SELECT id FROM v_effective_scopes WHERE kind IN ('org','team'))")
    }

    if (scopeId) {
      where.push('d.scope_id = ?')
      params.push(scopeId)
    }
    if (status) {
      where.push('d.status = ?')
      params.push(status)
    } else {
      where.push("d.status != 'archived'")
    }
    if (q) {
      where.push('d.title LIKE ?')
      params.push(`%${q}%`)
    }
    if(parsed.data.stale==='true'){where.push("d.volatility='volatile' AND d.updated_at<?");params.push(Date.now()-90*86400000)}
    if (tag) {
      // 标签筛选走 EXISTS 而非 IN 子查询,SQLite planner 会更愿意走 doc_tags.tag
      // 上的索引(就算没有专门建索引,doc_tags 也很小,N+1 可避免)。
      where.push('EXISTS (SELECT 1 FROM doc_tags t WHERE t.doc_id = d.id AND t.tag = ?)')
      params.push(tag)
    }

    const whereSql = where.join(' AND ')
    const total = (
      db
        .prepare(
          `SELECT COUNT(*) AS n
             FROM documents d
             JOIN document_families f ON f.id = d.family_id
            WHERE ${whereSql}`
        )
        .get(...params) as { n: number }
    ).n

    const rows = db
      .prepare(
        `SELECT d.id, d.title, d.source_type AS sourceType, d.status, d.fail_reason AS failReason,
                d.byte_size AS byteSize, d.sensitivity, d.volatility, d.version,
                d.created_at AS createdAt, d.updated_at AS updatedAt, d.indexed_at AS indexedAt,
                f.current_document_id AS currentDocumentId, d.fts_status AS ftsStatus, d.vector_status AS vectorStatus,
                d.index_model_version AS indexModelVersion,
                s.kind AS scopeKind, s.name AS scopeName, s.id AS scopeId,
                u.display_name AS ownerName, d.owner_id AS ownerId,
                (SELECT COUNT(*) FROM chunks c WHERE c.doc_id = d.id) AS chunkCount
           FROM documents d
           JOIN document_families f ON f.id = d.family_id
           JOIN v_effective_scopes s ON s.id = d.scope_id
           LEFT JOIN users u ON u.id = d.owner_id
          WHERE ${whereSql}
          ORDER BY d.updated_at DESC
          LIMIT ? OFFSET ?`
      )
      .all(...params, size, (page - 1) * size) as (Record<string, unknown> & {
      id: string
    })[]

    // 单独收集 tags:N+1 可避免 —— 一条 SQL 拉所有 doc 的 tag,内存里按 doc_id 聚合。
    // 列表里的 doc 可能成百上千,逐 doc 查 doc_tags 会把读放大数百倍。
    const ids = rows.map((r) => r.id)
    const tagsByDoc = new Map<string, string[]>()
    if (ids.length > 0) {
      const tagRows = db
        .prepare(
          `SELECT doc_id AS docId, tag FROM doc_tags WHERE doc_id IN (${ids.map(() => '?').join(',')})`
        )
        .all(...ids) as { docId: string; tag: string }[]
      for (const r of tagRows) {
        const list = tagsByDoc.get(r.docId)
        if (list) list.push(r.tag)
        else tagsByDoc.set(r.docId, [r.tag])
      }
    }
    const items = rows.map((r) => ({ ...r, tags: tagsByDoc.get(r.id) ?? [] }))

    return reply.send(ok({ items, total, page, size }))
  })

  app.get('/api/v1/docs/:id', { preHandler: app.authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const claims = (req as AuthedRequest).claims
    const ctx = loadManagementContext(db, claims.sub, claims.role)
    // 按 id 读取必须单独校验:不走检索链路,否则可以靠猜 id 绕过 scope。
    if (!canAccessDocument(db, ctx, id)) {
      return reply.code(404).send(fail(4041, '文档不存在或无权访问'))
    }

    const doc = db
      .prepare(
        `SELECT d.*, s.kind AS scopeKind, s.name AS scopeName, u.display_name AS ownerName
           FROM documents d
           JOIN v_effective_scopes s ON s.id = d.scope_id
           LEFT JOIN users u ON u.id = d.owner_id
          WHERE d.id = ?`
      )
      .get(id) as Record<string, unknown>
    const tags = db.prepare('SELECT tag FROM doc_tags WHERE doc_id = ?').all(id) as {
      tag: string
    }[]
    const chunkCount = (
      db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE doc_id = ?').get(id) as { n: number }
    ).n

    // 不回传 storage_key:内部路径没有对外价值,暴露只会方便探测。
    delete doc.storage_key
    return reply.send(ok({ ...doc, tags: tags.map((t) => t.tag), chunkCount }))
  })

  app.get('/api/v1/docs/:id/status', { preHandler: app.authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const claims = (req as AuthedRequest).claims
    const ctx = loadManagementContext(db, claims.sub, claims.role)

    // 状态接口需要看到 pending/parsing/chunking/embedding 等中间态才能让
    // 管理员观察进度 —— canAccessDocument 强制 status='ready' 会在这一阶段
    // 误返 404。这里单独校验 scope + sensitivity(对 archived/不存在仍然 404)。
    const row = db
      .prepare(
        'SELECT scope_id AS scopeId, sensitivity, status FROM documents WHERE id = ?'
      )
      .get(id) as { scopeId: string; sensitivity: number; status: string } | undefined
    if (
      !row ||
      row.status === 'archived' ||
      !canAccessScope(ctx, row.scopeId) ||
      row.sensitivity > ctx.clearance
    ) {
      return reply.code(404).send(fail(4041, '文档不存在或无权访问'))
    }

    const doc = { status: row.status, failReason: null as string | null }
    const jobRow = db
      .prepare('SELECT fail_reason AS failReason FROM documents WHERE id = ?')
      .get(id) as { failReason: string | null } | undefined
    doc.failReason = jobRow?.failReason ?? null
    const job = db
      .prepare(
        `SELECT stage, state, attempts, last_error AS lastError
           FROM ingest_jobs WHERE doc_id = ? ORDER BY created_at DESC LIMIT 1`
      )
      .get(id) as Record<string, unknown> | undefined

    const STAGES = ['pending', 'parsing', 'chunking', 'embedding', 'ready']
    const idx = STAGES.indexOf(doc.status)
    app.audit(req, 'doc_read', id, { kind: 'status' })
    return reply.send(
      ok({
        status: doc.status,
        failReason: doc.failReason,
        progress: doc.status === 'ready' ? 1 : idx < 0 ? 0 : idx / (STAGES.length - 1),
        job: job ?? null
      })
    )
  })

  /**
   * 文档内容查看。
   *
   *   GET /api/v1/docs/:id/content?page=N&range=seqStart:seqEnd&format=raw
   *
   * 与 /raw 的区别:/raw 永远返回完整原始文件(用于下载),/content 优先返回
   * 已分块文本(用于引用点击后的段落定位)。PDF/DOCX 等文件已经在摄取阶段
   * 解析成 chunk，因此同样返回文本；原始文件始终由 /raw 单独下载。
   */
  app.get(
    '/api/v1/docs/:id/content',
    { preHandler: app.authenticate },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const claims = (req as AuthedRequest).claims
      const ctx = loadManagementContext(db, claims.sub, claims.role)
      if (!canAccessDocument(db, ctx, id)) {
        return reply.code(404).send(fail(4041, '文档不存在或无权访问'))
      }

      const q = req.query as { page?: string; range?: string; afterSeq?: string; format?: string }
      const wantRaw = q.format === 'raw'

      const doc = db
        .prepare(
          'SELECT source_type AS sourceType, storage_key AS storageKey, title FROM documents WHERE id = ?'
        )
        .get(id) as { sourceType: string; storageKey: string | null; title: string } | undefined
      if (!doc) return reply.code(404).send(fail(4041, '文档不存在'))

      if (wantRaw) {
        return reply.send(
          ok({
            docId: id,
            title: doc.title,
            sourceType: doc.sourceType,
            text: null,
            chunks: [],
            rawUrl: doc.storageKey ? `/api/v1/docs/${id}/raw` : null
          })
        )
      }

      if (q.range && !/^-?\d+:-?\d+$/.test(q.range))
        return reply.code(400).send(fail(4001, 'range 必须是 start:end'))
      if (q.page && (!Number.isSafeInteger(Number(q.page)) || Number(q.page) < 1))
        return reply.code(400).send(fail(4001, 'page 必须是正整数'))
      if (q.afterSeq && (!Number.isSafeInteger(Number(q.afterSeq)) || Number(q.afterSeq) < 0))
        return reply.code(400).send(fail(4001, 'afterSeq 必须是非负整数'))
      const { chunks, hasMore, nextSeq } = readDocumentChunks(db, id, {
        page: q.page ? Number(q.page) : undefined,
        range: q.range,
        afterSeq: q.afterSeq ? Number(q.afterSeq) : undefined
      })

      const text = chunks.map((c) => c.text).join('\n\n')
      return reply.send(
        ok({
          docId: id,
          title: doc.title,
          sourceType: doc.sourceType,
          text,
          chunks,
          hasMore,
          nextSeq,
          rawUrl: doc.storageKey ? `/api/v1/docs/${id}/raw` : null
        })
      )
    }
  )

  /**
   * 文档段落拉取(REST,非 raw)。
   *
   *   POST /api/v1/docs/fetch  body: { doc_id, page?, range? }
   *
   * 插件 echo-agent-org 的 OrgFetchDocTool 用这条端点替代 MCP 路径,
   * 让 agentic 检索时也能取段落而非只 raw。
   * 与 MCP org_fetch_doc 行为一致 —— 同样权限校验、同样支持二进制类型。
   */
  app.post(
    '/api/v1/docs/fetch',
    { preHandler: app.authenticate },
    async (req, reply) => {
      const parsed = z
        .object({
          docId: z.string().min(1),
          // Older desktop clients explicitly sent null when a citation had no
          // page. Treat it the same as an omitted page and return the full doc.
          page: z.number().int().positive().nullish(),
          range: z.string().regex(/^-?\d+:-?\d+$/).optional(),
          afterSeq: z.number().int().min(0).nullish()
        })
        .safeParse(req.body ?? {})
      if (!parsed.success) {
        return reply
          .code(400)
          .send(fail(4001, `参数错误: ${parsed.error.issues[0]?.message ?? '未知'}`))
      }
      const claims = (req as AuthedRequest).claims
      const ctx = loadAccessContext(db, claims.sub)
      if (!canAccessDocument(db, ctx, parsed.data.docId)) {
        return reply.code(404).send(fail(4041, '文档不存在或无权访问'))
      }

      const doc = db
        .prepare(
          'SELECT source_type AS sourceType, title FROM documents WHERE id = ?'
        )
        .get(parsed.data.docId) as
        | { sourceType: string; title: string }
        | undefined
      if (!doc) return reply.code(404).send(fail(4041, '文档不存在'))

      const { chunks, hasMore, nextSeq } = readDocumentChunks(db, parsed.data.docId, parsed.data)
      const text = chunks.map((r) => r.text).join('\n\n')
      return reply.send(ok({ docId: parsed.data.docId, text, chunks, hasMore, nextSeq }))
    }
  )

  /** 原始文件下载。权限校验不可省 —— 这是绕过检索直接取内容的路径。 */
  app.get('/api/v1/docs/:id/raw', { preHandler: app.authenticate }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const claims = (req as AuthedRequest).claims
    const ctx = loadDocumentReadContext(db, claims.sub, claims.role)
    if (!canDownloadDocument(db, ctx, id)) {
      return reply.code(404).send(fail(4041, '文档不存在或无权访问'))
    }

    const doc = db
      .prepare('SELECT storage_key AS storageKey, title, source_type AS sourceType FROM documents WHERE id = ?')
      .get(id) as { storageKey: string; title: string; sourceType: string }
    if (!doc?.storageKey) return reply.code(404).send(fail(4042, '原始文件不存在'))

    const buf = await storage.get(doc.storageKey)
    if (!canDownloadDocument(db, loadDocumentReadContext(db,claims.sub,claims.role), id)) {
      return reply.code(404).send(fail(4041,'文档不存在或访问权限已撤销'))
    }
    // 强制下载而非内联渲染:HTML/SVG 内联会带来存储型 XSS。
    return reply
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(doc.title)}`)
      .header('content-type', 'application/octet-stream')
      .header('x-content-type-options', 'nosniff')
      .send(buf)
  })

  app.patch(
    '/api/v1/docs/:id',
    { preHandler: [app.authenticate, requireCurator] },
    async (req, reply) => {
      const parsed = PatchSchema.safeParse(req.body ?? {})
      if (!parsed.success) return reply.code(400).send(fail(4001, '参数错误'))
      const { id } = req.params as { id: string }
      const claims = (req as AuthedRequest).claims
      const ctx = loadManagementContext(db, claims.sub, claims.role)
      const current = db.prepare('SELECT scope_id AS scopeId, sensitivity, updated_at AS updatedAt,status FROM documents WHERE id=?')
        .get(id) as { scopeId: string; sensitivity: number; updatedAt:number;status: string } | undefined
      if (!current || current.status === 'archived' || !canAccessScope(ctx, current.scopeId) ||
          current.sensitivity > ctx.clearance) {
        return reply.code(404).send(fail(4041, '文档不存在或无权访问'))
      }

      const v = parsed.data
      if(v.ifUnmodifiedSince!==undefined&&v.ifUnmodifiedSince!==current.updatedAt)return reply.code(409).send(fail(4091,'文档已被其他人更新，请刷新后重试'))
      if(v.sensitivity!==undefined&&v.sensitivity>ctx.clearance)return reply.code(403).send(fail(4031,'不能设置高于自身权限的密级'))
      if(v.ownerId&&!db.prepare("SELECT 1 FROM users WHERE id=? AND status='active'").get(v.ownerId))return reply.code(400).send(fail(4001,'维护人不存在或已停用'))

      if(v.ownerId){
        const target=db.prepare('SELECT role FROM users WHERE id=?').get(v.ownerId) as any;
        const access=loadManagementContext(db,v.ownerId,target.role);
        if(!access.scopeIds.includes(v.scopeId??current.scopeId)||access.clearance<(v.sensitivity??current.sensitivity))return reply.code(400).send(fail(4001,'所选维护人无权访问调整后的文档，请先配置成员权限'));
      }
      // scope 与 sensitivity 调整是授权边界变化,不允许 curator 跨范围移动
      // 或扩大可见性 —— 否则一个可访问某文档的 curator 可以把文档移入
      // 其他团队、或把"机密"降到"公开"。仅 admin 可改这两项。
      if (v.scopeId !== undefined && claims.role !== 'admin') {
        return reply.code(403).send(fail(4036, '修改可见范围仅管理员可操作'))
      }
      if (v.scopeId !== undefined) {
        if (!canPublishDocument(db, ctx, claims.role, v.scopeId))
          return reply.code(403).send(fail(4036, '目标范围不可写入'))
      }
      if (v.sensitivity !== undefined && claims.role !== 'admin') {
        return reply.code(403).send(fail(4036, '修改密级仅管理员可操作'))
      }

      const sets: string[] = []
      const params: unknown[] = []
      if (v.title !== undefined) { sets.push('title = ?'); params.push(v.title) }
      if (v.scopeId !== undefined) { sets.push('scope_id = ?'); params.push(v.scopeId) }
      if (v.sensitivity !== undefined) { sets.push('sensitivity = ?'); params.push(v.sensitivity) }
      if (v.volatility !== undefined) { sets.push('volatility = ?'); params.push(v.volatility) }
      if (v.ownerId !== undefined) { sets.push('owner_id = ?'); params.push(v.ownerId) }

      db.transaction(() => {
        if (sets.length) {
          sets.push('updated_at = MAX(updated_at+1, ?)')
          params.push(Date.now())
          db.prepare(`UPDATE documents SET ${sets.join(', ')} WHERE id = ?`).run(...params, id)
        }
        // chunks 冗余了 scope_id/sensitivity 以免检索时 join,所以这里必须
        // 同步 —— 漏掉会让权限变更对已索引内容失效。
        if (v.scopeId !== undefined || v.sensitivity !== undefined) {
          const family=(db.prepare('SELECT family_id AS id FROM documents WHERE id=?').get(id) as any).id
          db.prepare('UPDATE documents SET scope_id=COALESCE(?,scope_id),sensitivity=COALESCE(?,sensitivity),updated_at=? WHERE family_id=?').run(v.scopeId??null,v.sensitivity??null,Date.now(),family)
          db.prepare(`UPDATE chunks SET scope_id=(SELECT scope_id FROM documents WHERE documents.id=chunks.doc_id),sensitivity=(SELECT sensitivity FROM documents WHERE documents.id=chunks.doc_id) WHERE doc_id IN (SELECT id FROM documents WHERE family_id=?)`).run(family)
          db.prepare(
            `UPDATE chunks SET
               scope_id = (SELECT scope_id FROM documents WHERE id = ?),
               sensitivity = (SELECT sensitivity FROM documents WHERE id = ?)
             WHERE doc_id = ?`
          ).run(id, id, id)
        }
        if (v.title !== undefined || v.scopeId !== undefined || v.ownerId !== undefined) {
          db.prepare(
            `UPDATE document_families SET
               canonical_title = COALESCE(?, canonical_title),
               folder_id = CASE WHEN ? IS NULL OR ?=scope_id THEN folder_id ELSE NULL END,
               scope_id = COALESCE(?, scope_id),
               owner_id = CASE WHEN ? THEN ? ELSE owner_id END,
               updated_at = ?
             WHERE id = (SELECT family_id FROM documents WHERE id = ?)`
          ).run(
            v.title ?? null,
            v.scopeId ?? null,
            v.scopeId ?? null,
            v.scopeId ?? null,
            v.ownerId !== undefined ? 1 : 0,
            v.ownerId ?? null,
            Date.now(),
            id
          )
        }
        if(v.ownerId!==undefined)db.prepare('UPDATE documents SET owner_id=? WHERE family_id=(SELECT family_id FROM documents WHERE id=?)').run(v.ownerId,id);
        if (v.tags) {
          db.prepare('DELETE FROM doc_tags WHERE doc_id = ?').run(id)
          for (const tag of v.tags) {
            db.prepare('INSERT OR IGNORE INTO doc_tags (doc_id, tag) VALUES (?,?)').run(id, tag)
          }
        }
      })()

      app.audit(req, 'patch', id, {
        changed: Object.keys(v),
        role: claims.role
      })
      return reply.send(ok({ updated: true }))
    }
  )

  app.post(
    '/api/v1/docs/:id/reindex',
    { preHandler: [app.authenticate, requireCurator] },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const claims = (req as AuthedRequest).claims
      const ctx = loadManagementContext(db, claims.sub, claims.role)
      const current = db.prepare('SELECT scope_id AS scopeId, sensitivity, status FROM documents WHERE id=?')
        .get(id) as { scopeId: string; sensitivity: number; status: string } | undefined
      if (!current || current.status === 'archived' || !canAccessScope(ctx, current.scopeId) ||
          current.sensitivity > ctx.clearance) {
        return reply.code(404).send(fail(4041, '文档不存在或无权访问'))
      }
      const doc = db.prepare(
        'SELECT source_type AS sourceType, byte_size AS byteSize FROM documents WHERE id=?'
      ).get(id) as { sourceType: string; byteSize: number } | undefined
      if (!doc) return reply.code(404).send(fail(4041, '文档不存在'))
      const capabilityError = await sourceCapabilityError(doc.sourceType, app.deps, doc.byteSize, isProjectScope(db, current.scopeId))
      if (capabilityError) return reply.code(503).send(fail(5033, capabilityError))
      enqueueIngest(db, id)
      app.audit(req, 'doc_reindex', id)
      return reply.send(ok({ queued: true }))
    }
  )

  /**
   * 新版本上传。
   *
   *   POST /api/v1/docs/:id/new-version  (multipart: file)
   *
   * 不修改旧文档的 chunks,新建一条 documents 行:
   *   - `supersedes_id` 指向旧版本;
   *   - `version` 在旧版基础上 +1;
   *   - 入摄取流水线重新生成 chunks/vectors;
   *   - 旧版 doc 与 chunks 保留(archived='no'),可继续被旧引用读到。
   *
   * 权限:沿用 PATCH 的策略 —— scope 与 sensitivity 由 admin 控制,这里
   * 只校验调用者对旧 doc 可见,新 doc 沿用旧 doc 的 scope/sensitivity。
   */
  app.post(
    '/api/v1/docs/:id/new-version',
    { preHandler: app.authenticate },
    async (req, reply) => {
      const oldId = (req.params as { id: string }).id
      const claims = (req as AuthedRequest).claims
      const ctx = loadManagementContext(db, claims.sub, claims.role)
      const old = db
        .prepare(
          `SELECT scope_id AS scopeId, sensitivity, sensitivity AS sens,
                  owner_id AS ownerId, version, source_type AS sourceType, title,
                  volatility, d.status,
                  family_id AS familyId, s.kind AS scopeKind
             FROM documents d JOIN v_effective_scopes s ON s.id=d.scope_id
            WHERE d.id = ?`
        )
        .get(oldId) as
        | {
            scopeId: string
            sensitivity: number
            ownerId: string | null
            version: number
            sourceType: string
            title: string
            volatility: 'stable' | 'volatile'
            status: string
            familyId: string | null
            scopeKind: string
          }
        | undefined
      if (!old || old.status !== 'ready') return reply.code(404).send(fail(4041, '原文档不存在或尚不可更新'))
      const mayManage = (claims.role === 'admin' && canAccessDocument(db, ctx, oldId)) ||
        (claims.role === 'curator' && canAccessDocument(db, ctx, oldId)) ||
        (old.ownerId === claims.sub && canAccessDocument(db, ctx, oldId) &&
          canPublishDocument(db, ctx, claims.role, old.scopeId))
      if (!mayManage) return reply.code(404).send(fail(4041, '原文档不存在或无权访问'))

      const data = await req.file({ limits: { fileSize: cfg.maxUploadBytes } })
      if (!data) return reply.code(400).send(fail(4001, '缺少文件'))
      const fileName = data.filename ?? 'untitled'
      // 必须与旧版本文件类型一致 —— 否则检索合并时 chunk 形态不一致。
      const newSourceType = sourceTypeFromName(fileName)
      if (newSourceType !== old.sourceType) {
        return reply
          .code(415)
          .send(fail(4152, `新版本必须与旧版本同类型 (${old.sourceType})`))
      }
      const capabilityError = await sourceCapabilityError(old.sourceType, app.deps, undefined, isProjectScope(db, old.scopeId))
      if (capabilityError) {
        data.file.resume()
        return reply.code(503).send(fail(5033, capabilityError))
      }
      const buf = await data.toBuffer()
      if (data.file.truncated) {
        return reply
          .code(413)
          .send(fail(4131, `文件超过上限 ${Math.floor(cfg.maxUploadBytes / 1048576)}MB`))
      }
      const sizedCapabilityError = await sourceCapabilityError(old.sourceType, app.deps, buf.length, isProjectScope(db, old.scopeId))
      if (sizedCapabilityError) return reply.code(503).send(fail(5033, sizedCapabilityError))
      const hash = createHash('sha256').update(buf).digest('hex')
      const ext = fileName.slice(fileName.lastIndexOf('.') + 1)
      const quarantineKey = await storage.put(buf, ext, 'quarantine/documents')
      const scanReport = await scanDocument(buf, old.sourceType, cfg)
      if (scanReport.status !== 'passed') {
        app.audit(req, 'document_scan_failed', oldId, {
          kind: 'new_version',
          findingCodes: scanReport.findings.map((item) => item.code)
        })
        await storage.delete(quarantineKey)
        return reply.code(422).send(fail(4221, '新版本技术扫描未通过'))
      }
      const storageKey = await storage.move(quarantineKey, 'published/documents')
      const newDocId = randomUUID()
      const now = Date.now()
      const title =
        (data.fields as Record<string, { value?: string } | undefined>).title?.value?.trim() ||
        `${old.title} (v${old.version + 1})`

      const familyId = old.familyId ?? createDocumentFamily(db, {
        scopeId: old.scopeId,
        title: old.title,
        ownerId: old.ownerId,
        now
      })
      if (!old.familyId) {
        db.prepare('UPDATE documents SET family_id = ? WHERE id = ?').run(familyId, oldId)
        db.prepare(
          `UPDATE document_families SET current_document_id = ? WHERE id = ?`
        ).run(oldId, familyId)
      }

      db.prepare(
        `INSERT INTO documents (id, scope_id, title, source_type, storage_key, content_hash,
                                byte_size, owner_id, sensitivity, volatility, status,
                                supersedes_id, version, family_id, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?)`
      ).run(
        newDocId,
        old.scopeId,
        title,
        old.sourceType,
        storageKey,
        hash,
        buf.length,
        old.ownerId ?? claims.sub,
        old.sensitivity,
        old.volatility,
        oldId,
        old.version + 1,
        familyId,
        now,
        now
      )

      enqueueIngest(db, newDocId)
      app.audit(req, 'upload', newDocId, {
        title,
        supersedes: oldId,
        bytes: buf.length
      })
      return reply.send(
        ok({
          docId: newDocId,
          supersedesId: oldId,
          version: old.version + 1,
          status: 'pending',
          dedup: false
        })
      )
    }
  )

  /**
   * 软删。
   *
   * 立即删除 chunk,让内容当场从检索中消失;documents 行保留为 archived,
   * 使引用历史与审计仍可追溯。
   */
  app.delete(
    '/api/v1/docs/:id',
    { preHandler: app.authenticate },
    async (req, reply) => {
      const { id } = req.params as { id: string }
      const claims = (req as AuthedRequest).claims
      const ctx = loadManagementContext(db, claims.sub, claims.role)
      const row = db.prepare(
        `SELECT d.owner_id AS ownerId, s.kind AS scopeKind
           FROM documents d JOIN v_effective_scopes s ON s.id=d.scope_id
          WHERE d.id=?`
      ).get(id) as { ownerId: string | null; scopeKind: string } | undefined
      const mayManage = (claims.role === 'admin' && canAccessDocument(db, ctx, id)) ||
        (claims.role === 'curator' && canAccessDocument(db, ctx, id)) ||
        (row?.ownerId === claims.sub && canAccessDocument(db, ctx, id))
      if (!mayManage) {
        return reply.code(404).send(fail(4041, '文档不存在或无权访问'))
      }

      db.transaction(() => {
        const now = Date.now()
        deleteChunks(db, id)
        db.prepare(
          "UPDATE documents SET status = 'archived', updated_at = ? WHERE id = ?"
        ).run(now, id)
        archiveFamilyIfCurrent(db, id, now)
        db.prepare("DELETE FROM ingest_jobs WHERE doc_id = ? AND state != 'done'").run(id)
      })()

      app.audit(req, 'delete', id)
      return reply.send(ok({ archived: true }))
    }
  )
}
