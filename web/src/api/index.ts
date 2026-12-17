import client from './client'
import type {
  AuthState,
  SessionUser,
  User,
  Group,
  Scope,
  Role,
  DocListResult,
  DocumentItem,
  IngestStatus,
  OrgMemory,
  ModelConfig,
  ModelTarget,
  AuditLog,
  EnterprisePolicy,
} from '../types'

// 所有路径都带 /api/v1 前缀。旧版无前缀的路径已不存在 —— 上一版前端调用
// /api/auth/login、/api/project-memory 等,新服务端全部 404。

// ── 认证 ──────────────────────────────────────────────────────────────────
export const login = (username: string, password: string): Promise<AuthState> =>
  client.post('/api/v1/admin/auth/login', { username, password })

export const logout = (): Promise<unknown> => client.post('/api/v1/admin/auth/logout')

export const me = (): Promise<SessionUser> => client.get('/api/v1/admin/auth/me')

// ── 用户与分组 ────────────────────────────────────────────────────────────
export const listUsers = (): Promise<User[]> => client.get('/api/v1/admin/users')

export const createUser = (body: {
  username: string
  password: string
  displayName?: string
  email?: string
  role?: Role
  clearance?: number
  departmentId?: string | null
  groupIds?: string[]
}): Promise<User> => client.post('/api/v1/admin/users', body)

export interface MemberImportResult {
  rows: number
  createdMembers: number
  updatedMembers: number
  unchangedMembers: number
  createdGroups: number
}

export const importMembers = (file: File): Promise<MemberImportResult> => {
  const form = new FormData()
  form.append('file', file)
  return client.post('/api/v1/admin/users/import', form)
}

export const updateUser = (
  id: string,
  body: {
    displayName?: string
    email?: string | null
    role?: Role
    status?: 'active' | 'disabled'
    clearance?: number
    departmentId?: string | null
  groupIds?: string[]
  },
): Promise<User> => client.patch(`/api/v1/admin/users/${id}`, body)

export const previewUserDeletion = (id: string): Promise<{
  ownedProjectCount: number
  projectVersion: string
  candidates: Pick<User, 'id' | 'displayName' | 'username'>[]
}> => client.get(`/api/v1/admin/users/${encodeURIComponent(id)}/deletion-preview`)

export const deleteUser = (id: string, transfer?: {
  transferToUserId: string
  projectVersion: string
}): Promise<{ deleted: true }> => client.delete(`/api/v1/admin/users/${encodeURIComponent(id)}`, { data: transfer })

export const resetPassword = (id: string, password: string): Promise<unknown> =>
  client.post(`/api/v1/admin/users/${id}/password`, { password })

/** 强制该用户全部设备下线。离职、凭证泄露时用。 */
export const revokeSessions = (id: string): Promise<unknown> =>
  client.post(`/api/v1/admin/users/${id}/revoke-sessions`)

export const listGroups = (): Promise<Group[]> => client.get('/api/v1/admin/groups')

export const createGroup = (body: {
  name: string
  parentId?: string | null
  description?: string
}): Promise<Group> => client.post('/api/v1/admin/groups', body)

export const listScopes = (): Promise<Scope[]> => client.get('/api/v1/scopes')

// ── 文档 ──────────────────────────────────────────────────────────────────
export const listDocs = (params: {
  scopeId?: string
  status?: string
  q?: string
  tag?: string
  page?: number
  size?: number
  view?: 'accessible' | 'manage'
}): Promise<DocListResult> => client.get('/api/v1/docs', { params })

export interface DocumentContentPage {
  docId: string
  title: string
  text: string
  hasMore: boolean
  nextSeq: number | null
}

export const getDocumentContent = (id: string, afterSeq?: number): Promise<DocumentContentPage> =>
  client.get(`/api/v1/docs/${encodeURIComponent(id)}/content`, { params: { afterSeq } })

export const downloadDocRaw = (id: string): Promise<Blob> =>
  client.get(`/api/v1/docs/${encodeURIComponent(id)}/raw`, { responseType: 'blob' })

export const getDoc = (id: string): Promise<DocumentItem & { tags: string[] }> =>
  client.get(`/api/v1/docs/${id}`)

export const getDocStatus = (id: string): Promise<IngestStatus> =>
  client.get(`/api/v1/docs/${id}/status`)

export const uploadDoc = (
  file: File,
  fields: {
    scopeId: string
    title?: string
    tags?: string
    sensitivity?: number
    volatility?: string
  },
): Promise<{ docId: string; status: string; dedup: boolean }> => {
  const form = new FormData()
  form.append('scopeId', fields.scopeId)
  if (fields.title) form.append('title', fields.title)
  if (fields.tags) form.append('tags', fields.tags)
  if (fields.sensitivity != null) form.append('sensitivity', String(fields.sensitivity))
  if (fields.volatility) form.append('volatility', fields.volatility)
  // file 必须最后 append:服务端按流式顺序读取,先拿到普通字段才能在读文件前
  // 完成权限与 scope 校验。
  form.append('file', file)
  return client.post('/api/v1/docs/upload', form)
}

export const patchDoc = (
  id: string,
  body: {
    ifUnmodifiedSince?:number
    title?: string
    scopeId?: string
    sensitivity?: number
    volatility?: string
    ownerId?: string | null
    tags?: string[]
  },
): Promise<unknown> => client.patch(`/api/v1/docs/${id}`, body)

export const reindexDoc = (id: string): Promise<unknown> =>
  client.post(`/api/v1/docs/${id}/reindex`)

export const deleteDoc = (id: string): Promise<unknown> => client.delete(`/api/v1/docs/${id}`)

export const disableSkill = (id: string, note: string): Promise<unknown> =>
  client.post(`/api/v1/admin/skills/${id}/disable`, { note })

export const rollbackSkill = (id: string, versionId: string): Promise<unknown> =>
  client.post(`/api/v1/admin/skills/${id}/rollback`, { versionId })

export const getEnterprisePolicy = (): Promise<EnterprisePolicy> =>
  client.get('/api/v1/admin/enterprise-policy')

export const updateEnterprisePolicy = (
  policy: Omit<EnterprisePolicy, 'version' | 'updatedAt'>,
): Promise<EnterprisePolicy> => client.put('/api/v1/admin/enterprise-policy', policy)

// ── 组织记忆 ──────────────────────────────────────────────────────────────
export const listMemories = (params: {
  kind?: string
  scope?: string
  status?: string
  q?: string
}): Promise<OrgMemory[]> => client.get('/api/v1/memories', { params })

export const patchMemory = (
  id: string,
  body: {
    content?: string
    rationale?: string | null
    confidence?: number
    validUntil?: number | null
    status?: string
  },
): Promise<unknown> => client.patch(`/api/v1/memories/${id}`, body)

export const retireMemory = (id: string): Promise<unknown> =>
  client.delete(`/api/v1/memories/${id}`)

// ── 模型配置 ────────────────────────────────────────────────────────────
export const getModelConfig = (): Promise<ModelConfig> => client.get('/api/v1/model-config')

export const putModelConfig = (body: { section: ModelTarget | 'advanced' } & Record<string, unknown>): Promise<unknown> =>
  client.put('/api/v1/admin/model-config', body)

export const listAudit = (params: {
  action?: string
  actorId?: string
  from?: number
  to?: number
  limit?: number
}): Promise<AuditLog[]> => client.get('/api/v1/admin/audit', { params })
