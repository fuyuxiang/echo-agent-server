import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { AuthedRequest } from '../auth/jwt.js'
import { canAccessScope, canPublishDocument, loadDocumentReadContext } from '../auth/scopes.js'
import { fail, ok } from '../reply.js'
import { scanExpertDefinition } from '../security/content-scanner.js'

export const ORGANIZATION_EXPERT_VERSION = 2

const querySchema = z.object({
  scopeId: z.string().min(1).max(512).optional(),
  q: z.string().trim().max(2000).default(''),
  mine: z.enum(['true', 'false']).default('false'),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20)
})

const references = z.array(z.string().min(1).max(256).regex(/^[^\p{Cc}]+$/u)
  .refine(value => value === value.trim())).max(64)
const capabilitiesSchema = z.object({
  tools: references,
  disallowedTools: references,
  discoverSkills: z.boolean(),
  inheritSkills: z.boolean(),
  mcpServers: references,
  mcpInheritance: z.union([
    z.enum(['all', 'none']),
    z.object({ named: references }).strict(),
    z.object({ except: references }).strict()
  ]),
  agentsMd: z.boolean(),
  injectDefaultTools: z.boolean(),
  promptMode: z.enum(['extend', 'full'])
}).strict()

const expertSchema = z.object({
  scopeId: z.string().min(1).max(512),
  name: z.string().trim().min(1).max(256).regex(/^[^\p{Cc}]+$/u),
  description: z.string().max(4096).refine(value => !value.includes('\0')),
  prompt: z.string().max(64 * 1024).refine(value => Boolean(value.trim()) && !value.includes('\0')),
  skills: references,
  capabilities: capabilitiesSchema
}).strict()

const withdrawSchema = z.object({ revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict()

const from = `FROM organization_experts e
  JOIN v_effective_scopes s ON s.id = e.scope_id
  JOIN users u ON u.id = e.owner_id`
const visibleScope = `s.kind IN ('org','team') AND NOT EXISTS (
  SELECT 1 FROM projects p WHERE p.scope_id = s.id AND p.deleted_at IS NOT NULL
)`
const summary = `e.id, e.name, e.description, e.scope_id AS scopeId,
  s.name AS scopeName, s.kind AS scopeKind, u.display_name AS ownerName,
  e.updated_at AS updatedAt, e.revision,
  CASE WHEN e.withdrawn_at IS NOT NULL THEN 'withdrawn'
       WHEN e.capabilities_json IS NULL THEN 'legacy' ELSE 'published' END AS state`

interface Submission {
  id: string
  revision: number
  description: string
  prompt: string
  skillsJson: string
  capabilitiesJson: string | null
  withdrawnAt: number | null
}

export function registerOrganizationExpertRoutes(app: FastifyInstance): void {
  const { db, cfg } = app.deps
  const findSubmission = db.prepare(`SELECT id, revision, description, prompt, skills_json AS skillsJson,
      capabilities_json AS capabilitiesJson, withdrawn_at AS withdrawnAt
      FROM organization_experts WHERE scope_id = ? AND owner_id = ? AND name = ?`)

  app.get('/api/v1/experts', { preHandler: app.authenticate }, async (req, reply) => {
    const parsed = querySchema.safeParse(req.query)
    if (!parsed.success) return reply.code(400).send(fail(4001, '专家查询参数无效'))
    const { scopeId, q, mine, page, size } = parsed.data
    const claims = (req as AuthedRequest).claims
    const context = loadDocumentReadContext(db, claims.sub, claims.role)
    const scopes = scopeId ? context.scopeIds.filter(id => id === scopeId) : context.scopeIds
    if (!scopes.length) return reply.send(ok({ items: [], total: 0, page, size }))
    const where = [visibleScope, `e.scope_id IN (${scopes.map(() => '?').join(',')})`]
    const params: string[] = [...scopes]
    if (mine === 'true') {
      where.push('e.owner_id = ?')
      params.push(claims.sub)
    } else {
      where.push('e.withdrawn_at IS NULL AND e.capabilities_json IS NOT NULL')
    }
    if (q) {
      where.push('(instr(lower(e.name), lower(?)) > 0 OR instr(lower(e.description), lower(?)) > 0)')
      params.push(q, q)
    }
    const clause = `${from} WHERE ${where.join(' AND ')}`
    const { total } = db.prepare(`SELECT count(*) AS total ${clause}`).get(...params) as { total: number }
    const items = db.prepare(`SELECT ${summary}, (e.owner_id = ? AND e.withdrawn_at IS NULL) AS canWithdraw
      ${clause} ORDER BY e.updated_at DESC, e.id LIMIT ? OFFSET ?`)
      .all(claims.sub, ...params, size, (page - 1) * size) as (Record<string, unknown> & { canWithdraw: number })[]
    return reply.send(ok({ items: items.map(item => ({ ...item, canWithdraw: Boolean(item.canWithdraw) })), total, page, size }))
  })

  app.get('/api/v1/experts/:id', { preHandler: app.authenticate }, async (req, reply) => {
    const { protocol } = req.query as { protocol?: string }
    if (protocol !== String(ORGANIZATION_EXPERT_VERSION)) {
      return reply.code(426).send(fail(4261, '请升级桌面端后查看或下载组织专家'))
    }
    const { id } = req.params as { id: string }
    const claims = (req as AuthedRequest).claims
    const row = db.prepare(`SELECT ${summary}, e.prompt, e.owner_id AS ownerId,
      e.skills_json AS skillsJson, e.capabilities_json AS capabilitiesJson ${from}
      WHERE e.id = ? AND ${visibleScope}
        AND ((e.withdrawn_at IS NULL AND e.capabilities_json IS NOT NULL) OR e.owner_id = ?)`)
      .get(id, claims.sub) as ({
        scopeId: string; ownerId: string; state: string; skillsJson: string; capabilitiesJson: string | null
      } & Record<string, unknown>) | undefined
    if (!row || !canAccessScope(loadDocumentReadContext(db, claims.sub, claims.role), row.scopeId)) {
      return reply.code(404).send(fail(4041, '专家不存在或无权查看'))
    }
    const { ownerId, skillsJson, capabilitiesJson, ...expert } = row
    return reply.send(ok({
      ...expert,
      canWithdraw: ownerId === claims.sub && row.state !== 'withdrawn',
      skills: JSON.parse(skillsJson),
      capabilities: capabilitiesJson ? JSON.parse(capabilitiesJson) : null
    }))
  })

  app.post('/api/v1/experts', { preHandler: app.authenticate }, async (req, reply) => {
    const parsed = expertSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send(fail(4001, '专家内容或能力配置无效，请核对定义并使用新版桌面端'))
    const { scopeId, name, description, prompt, skills, capabilities } = parsed.data
    const claims = (req as AuthedRequest).claims
    const mayPublish = () => {
      const scope = db.prepare(`SELECT id FROM v_effective_scopes s WHERE id = ? AND ${visibleScope}`).get(scopeId)
      return Boolean(scope) && canPublishDocument(db, loadDocumentReadContext(db, claims.sub, claims.role), claims.role, scopeId)
    }
    if (!mayPublish()) return reply.code(403).send(fail(4031, '无权向此范围上传专家'))
    const beforeScan = findSubmission.get(scopeId, claims.sub, name) as Submission | undefined
    const skillsJson = JSON.stringify(skills)
    const capabilitiesJson = JSON.stringify(capabilities)
    const report = await scanExpertDefinition(Buffer.from([name, description, prompt, ...skills, capabilitiesJson].join('\n')), cfg)
    if (report.status !== 'passed') {
      return reply.code(422).send(fail(4221, report.findings.find(f => f.severity === 'critical' || f.severity === 'high')?.message ?? '专家安全检查未通过'))
    }
    const result = db.transaction(() => {
      // Recheck both permissions and the shared revision after async scanning.
      if (!mayPublish()) return 'forbidden'
      const current = findSubmission.get(scopeId, claims.sub, name) as Submission | undefined
      if (current && current.withdrawnAt === null && current.description === description &&
          current.prompt === prompt && current.skillsJson === skillsJson && current.capabilitiesJson === capabilitiesJson) {
        return { id: current.id, revision: current.revision, changed: false }
      }
      if (current?.revision !== beforeScan?.revision) return 'conflict'
      const now = Date.now()
      if (current) {
        const revision = current.revision + 1
        db.prepare(`UPDATE organization_experts SET description = ?, prompt = ?, skills_json = ?,
          capabilities_json = ?, updated_at = ?, revision = ?, withdrawn_at = NULL WHERE id = ?`)
          .run(description, prompt, skillsJson, capabilitiesJson, now, revision, current.id)
        return { id: current.id, revision, changed: true }
      }
      const id = randomUUID()
      db.prepare(`INSERT INTO organization_experts
        (id,scope_id,owner_id,name,description,prompt,skills_json,capabilities_json,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(id, scopeId, claims.sub, name, description, prompt, skillsJson, capabilitiesJson, now)
      return { id, revision: 1, changed: true }
    })()
    if (result === 'forbidden') return reply.code(403).send(fail(4031, '无权向此范围上传专家'))
    if (result === 'conflict') return reply.code(409).send(fail(4091, '共享版本已变化，请刷新后重新确认发布'))
    if (result.changed) app.audit(req, 'expert_publish', result.id, { scopeId, revision: result.revision })
    return reply.send(ok({ id: result.id, revision: result.revision }))
  })

  app.post('/api/v1/experts/:id/withdraw', { preHandler: app.authenticate }, async (req, reply) => {
    const parsed = withdrawSchema.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send(fail(4001, '撤回版本无效'))
    const { id } = req.params as { id: string }
    const claims = (req as AuthedRequest).claims
    const result = db.transaction(() => {
      const current = db.prepare(`SELECT revision, withdrawn_at AS withdrawnAt FROM organization_experts
        WHERE id = ? AND owner_id = ?`).get(id, claims.sub) as { revision: number; withdrawnAt: number | null } | undefined
      if (!current) return 'missing'
      if (current.withdrawnAt !== null) return { revision: current.revision, changed: false }
      if (current.revision !== parsed.data.revision) return 'conflict'
      const revision = current.revision + 1
      const now = Date.now()
      db.prepare('UPDATE organization_experts SET withdrawn_at = ?, updated_at = ?, revision = ? WHERE id = ?')
        .run(now, now, revision, id)
      return { revision, changed: true }
    })()
    if (result === 'missing') return reply.code(404).send(fail(4041, '专家不存在或无权撤回'))
    if (result === 'conflict') return reply.code(409).send(fail(4091, '专家版本已变化，请刷新后重新确认撤回'))
    if (result.changed) app.audit(req, 'expert_withdraw', id, { revision: result.revision })
    return reply.send(ok({ id, revision: result.revision, state: 'withdrawn' }))
  })
}
