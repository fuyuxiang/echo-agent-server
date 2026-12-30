import { createHash } from 'node:crypto'
import type { Deps } from '../types.js'
import { serviceHost } from '../kb/services/vlm.js'
import { searchPolicy } from './conversation-search.js'
import type { Config } from '../config.js'
import type { DB } from '../db/index.js'
import { documentCapabilities } from '../models/document-capabilities.js'
import { organizationProjectModels, resolveChatConfig } from '../models/chat-config.js'

type ProjectScope = { id: string; scopeId: string }
type ScopeOption = { id: string; name: string; kind: 'org' | 'team' }
type SettingsRow = { revision: number; modelId: string | null }
export type SettingsPatch = { expectedRevision: number; modelId?: string | null; scopeIds?: string[] }
export class ProjectSettingsFault extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export function readProjectSettings(db: DB, projectId: string): SettingsRow {
  return db.prepare('SELECT conversation_settings_revision AS revision,conversation_model_id AS modelId FROM projects WHERE id=?')
    .get(projectId) as SettingsRow
}

function configuredScopes(db: DB, projectId: string): string[] {
  const rows = db.prepare('SELECT scope_id AS id FROM project_conversation_knowledge_scopes WHERE project_id=? ORDER BY scope_id')
    .all(projectId) as { id: string }[]
  return rows.map(row => row.id)
}

/**
 * Public project discussion is readable by all active members, including viewers.
 * Its external knowledge must be authorized to that same audience by the
 * live organization scope view. Private scopes can never be selected.
 */
const scopeAudience = `s.kind IN ('org','team') AND s.id<>@scopeId AND NOT EXISTS (
  SELECT 1 FROM project_members pm JOIN users u ON u.id=pm.user_id AND u.status='active'
   WHERE pm.project_id=@projectId AND NOT EXISTS (
    SELECT 1 FROM v_user_scopes us WHERE us.user_id=pm.user_id AND us.scope_id=s.id
   )
)`

function scopeOptions(db: DB, project: ProjectScope): ScopeOption[] {
  return db.prepare(`SELECT s.id,s.name,s.kind FROM v_effective_scopes s
    WHERE ${scopeAudience} ORDER BY s.kind,s.name COLLATE NOCASE,s.id`)
    .all({ scopeId: project.scopeId, projectId: project.id }) as ScopeOption[]
}

export function projectKnowledgeScopes(db: DB, project: ProjectScope): string[] {
  const rows = db.prepare(`SELECT s.id FROM project_conversation_knowledge_scopes pc
    JOIN v_effective_scopes s ON s.id=pc.scope_id WHERE pc.project_id=@projectId AND ${scopeAudience} ORDER BY s.id`)
    .all({ scopeId: project.scopeId, projectId: project.id }) as { id: string }[]
  return [project.scopeId, ...rows.map(row => row.id)]
}

export function projectAudienceClearance(db: DB, projectId: string): number {
  return (db.prepare(`SELECT min(u.clearance) AS maximum FROM project_members m
    JOIN users u ON u.id=m.user_id AND u.status='active' WHERE m.project_id=?`)
    .get(projectId) as { maximum: number | null }).maximum ?? -1
}

export function projectConversationVisibility(db: DB, project: ProjectScope, clearance: number): string {
  const history = db.prepare('SELECT conversation_history_revision AS revision FROM projects WHERE id=?')
    .get(project.id) as { revision: number }
  const scopes = createHash('sha256').update(JSON.stringify(projectKnowledgeScopes(db, project))).digest('hex')
  return `${history.revision}:${clearance}:${scopes}`
}

export function canUseProjectKnowledgeScope(db: DB, project: ProjectScope, documentScopeId: string): boolean {
  if (project.scopeId === documentScopeId) return true
  return !!db.prepare(`SELECT 1 FROM project_conversation_knowledge_scopes pc
    JOIN v_effective_scopes s ON s.id=pc.scope_id WHERE pc.project_id=@projectId AND pc.scope_id=@documentScopeId AND ${scopeAudience}`)
    .get({ scopeId: project.scopeId, projectId: project.id, documentScopeId })
}

export function fallbackOcrHost({cfg, vlmClient, ocrClient}: Deps) {
  const ocr = ocrClient.configured && serviceHost(cfg.ocrUrl)
  return cfg.projectEchoAnalysis && vlmClient.configured && vlmClient.host && ocr && ocr !== vlmClient.host ? ocr : undefined
}

export function presentProjectSettings(deps: Deps, project: ProjectScope, canManage: boolean) {
  const { db, cfg, vlmClient, ocrClient } = deps
  const settings = readProjectSettings(db, project.id)
  const chat = resolveChatConfig(db, cfg, settings.modelId)
  return {
    ...settings,
    publicSearch: searchPolicy(cfg),
    documentCapabilities: cfg.projectEchoAnalysis && cfg.projectEchoDocuments && cfg.documentPlanner && chat.configured
      ? documentCapabilities(db, cfg, chat) : undefined,
    inputServices: {
      chat: chat.configured ? serviceHost(chat.baseUrl) : undefined,
      analysis: cfg.projectEchoAnalysis, documents: cfg.projectEchoAnalysis && cfg.projectEchoDocuments,
      vision: cfg.projectEchoAnalysis && vlmClient.configured ? vlmClient.host : undefined,
      ocr: cfg.projectEchoAnalysis && ocrClient.configured ? serviceHost(cfg.ocrUrl) : undefined
    },
    canManage,
    activeModelId: chat.configured ? chat.model : null,
    modelOptions: organizationProjectModels(db, cfg).map(id => ({ id, label: id })),
    // Keep saved choices visible for recovery. Options disclose names only
    // when every current member is allowed to read the corresponding scope.
    scopeIds: canManage ? configuredScopes(db, project.id) : projectKnowledgeScopes(db, project).slice(1),
    scopeOptions: scopeOptions(db, project)
  }
}

export function updateProjectSettings(db: DB, cfg: Config, project: ProjectScope, actorId: string, patch: SettingsPatch): boolean {
  return db.transaction(() => {
    const authorized = db.prepare(`SELECT 1 FROM projects p JOIN project_members m ON m.project_id=p.id
      JOIN users u ON u.id=m.user_id AND u.status='active' WHERE p.id=? AND p.deleted_at IS NULL AND m.user_id=? AND m.role='admin'`)
      .get(project.id, actorId)
    if (!authorized) throw new ProjectSettingsFault(403, '项目设置需要有效的项目管理员身份')
    const current = readProjectSettings(db, project.id)
    if (current.revision !== patch.expectedRevision) {
      throw new ProjectSettingsFault(409, '项目对话设置已更新，请刷新后重试')
    }
    if (patch.modelId && !organizationProjectModels(db, cfg).includes(patch.modelId)) {
      throw new ProjectSettingsFault(400, '该模型未获组织批准或当前不可用')
    }
    const currentScopes = configuredScopes(db, project.id)
    const scopeIds = patch.scopeIds ? [...new Set(patch.scopeIds)].sort() : currentScopes
    if (patch.scopeIds) {
      const approved = new Set(scopeOptions(db, project).map(scope => scope.id))
      if (scopeIds.some(id => !approved.has(id) && !currentScopes.includes(id))) {
        throw new ProjectSettingsFault(400, '新增知识范围必须允许当前全部项目成员访问')
      }
    }
    const changedScopes = JSON.stringify(scopeIds) !== JSON.stringify(currentScopes)
    const modelId = patch.modelId === undefined ? current.modelId : patch.modelId
    if (!changedScopes && modelId === current.modelId) return false
    db.prepare(`UPDATE projects SET conversation_settings_revision=conversation_settings_revision+1,conversation_model_id=?,
      conversation_history_revision=conversation_history_revision+?,revision=revision+1,updated_at=? WHERE id=?`)
      .run(modelId, changedScopes ? 1 : 0, Date.now(), project.id)
    if (changedScopes) {
      db.prepare('DELETE FROM project_conversation_knowledge_scopes WHERE project_id=?').run(project.id)
      const insert = db.prepare('INSERT INTO project_conversation_knowledge_scopes(project_id,scope_id) VALUES (?,?)')
      for (const id of scopeIds) insert.run(project.id, id)
    }
    return true
  }).immediate()
}
