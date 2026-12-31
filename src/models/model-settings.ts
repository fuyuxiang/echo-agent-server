import { randomUUID } from 'node:crypto'
import type { Config } from '../config.js'
import type { DB } from '../db/index.js'
import { decryptSecret, deriveKey, encryptSecret } from '../crypto.js'
import { VECTOR_INDEX_DIM } from '../kb/vector-schema.js'
import { settings } from '../gateway/usage.js'

export type CheckTarget = 'chat' | 'embed' | 'rerank'

export interface ModelRow {
  managed: number
  chat_provider: string
  chat_model: string
  chat_base_url: string | null
  chat_key_enc: string | null
  project_chat_models: string
  embed_model: string
  embed_dim: number
  embed_url: string | null
  embed_key_enc: string | null
  rerank_enabled: number
  rerank_model: string | null
  rerank_url: string | null
  rerank_key_enc: string | null
  vlm_use_chat: number
  vlm_url: string | null
  vlm_key_enc: string | null
  vlm_model: string | null
  ocr_url: string | null
  ocr_key_enc: string | null
  transcribe_url: string | null
  transcribe_key_enc: string | null
  transcribe_model: string
  transcribe_timeout_ms: number
  required_capabilities: string
  chat_revision: number
  embed_revision: number
  rerank_revision: number
  updated_by: string | null
  updated_at: number
}

export function modelRow(db: DB): ModelRow {
  const row = findRow(db)
  if (!row) throw new Error('模型配置尚未初始化')
  return row
}

function findRow(db: DB): ModelRow | undefined {
  return db.prepare("SELECT * FROM model_configs WHERE id='default'").get() as ModelRow | undefined
}

function writeRow(db: DB, row: ModelRow): void {
  db.prepare(`UPDATE model_configs SET managed=1,
    chat_provider=@chat_provider, chat_model=@chat_model, chat_base_url=@chat_base_url,
    chat_key_enc=@chat_key_enc, project_chat_models=@project_chat_models,
    embed_model=@embed_model, embed_dim=@embed_dim, embed_url=@embed_url, embed_key_enc=@embed_key_enc,
    rerank_enabled=@rerank_enabled, rerank_model=@rerank_model, rerank_url=@rerank_url, rerank_key_enc=@rerank_key_enc,
    vlm_use_chat=@vlm_use_chat, vlm_url=@vlm_url, vlm_key_enc=@vlm_key_enc, vlm_model=@vlm_model,
    ocr_url=@ocr_url, ocr_key_enc=@ocr_key_enc,
    transcribe_url=@transcribe_url, transcribe_key_enc=@transcribe_key_enc, transcribe_model=@transcribe_model,
    transcribe_timeout_ms=@transcribe_timeout_ms, required_capabilities=@required_capabilities,
    chat_revision=@chat_revision, embed_revision=@embed_revision, rerank_revision=@rerank_revision,
    updated_by=@updated_by, updated_at=@updated_at WHERE id='default'`).run(row)
}

/** Import the effective legacy configuration once, before building any clients.
 * An existing row owns its chat URL (including NULL for the official service).
 * Only a missing key used to inherit the environment credential. */
export function initializeModelConfig(db: DB, legacy: () => Config): void {
  db.transaction(() => {
    const old = findRow(db)
    if (old?.managed) return
    const cfg = legacy()
    const key = deriveKey(cfg.masterKey)
    const seal = (v?: string) => v ? encryptSecret(v, key) : null
    const dim = old?.embed_dim ?? cfg.embedDim
    if (dim !== VECTOR_INDEX_DIM) throw new Error(`嵌入维度 ${dim} 与当前向量索引维度 ${VECTOR_INDEX_DIM} 不一致，需要全量重建索引`)
    const revision = settings(db).revision
    const row: ModelRow = {
      managed: 1,
      chat_provider: old?.chat_provider || cfg.chatProvider,
      chat_model: old?.chat_model?.trim() || cfg.chatModel?.trim() || '',
      chat_base_url: old ? old.chat_base_url : cfg.chatBaseUrl || null,
      chat_key_enc: old?.chat_key_enc || seal(cfg.chatKey?.trim()),
      project_chat_models: JSON.stringify(cfg.projectChatModels),
      embed_model: old?.embed_model ?? cfg.embedModel, embed_dim: dim,
      embed_url: cfg.embedUrl || null, embed_key_enc: seal(cfg.embedKey),
      rerank_model: old?.rerank_model ?? cfg.rerankModel, rerank_enabled: Number(cfg.rerankEnabled),
      rerank_url: cfg.rerankUrl || null, rerank_key_enc: seal(cfg.rerankKey),
      vlm_model: old?.vlm_model ?? cfg.vlmModel ?? null, vlm_use_chat: Number(cfg.vlmUseChat),
      vlm_url: cfg.vlmUrl || null, vlm_key_enc: seal(cfg.vlmKey),
      ocr_url: cfg.ocrUrl || null, ocr_key_enc: seal(cfg.ocrKey),
      transcribe_url: cfg.transcribeUrl || null, transcribe_key_enc: seal(cfg.transcribeKey),
      transcribe_model: cfg.transcribeModel, transcribe_timeout_ms: cfg.transcribeTimeoutMs,
      required_capabilities: JSON.stringify([
        cfg.requireChat && 'chat', cfg.requireOcr && 'kb_ocr', cfg.requireVlm && 'kb_vlm',
        cfg.requireTranscription && 'transcription'
      ].filter(Boolean)),
      chat_revision: revision, embed_revision: revision, rerank_revision: revision,
      updated_by: old?.updated_by ?? null, updated_at: old?.updated_at ?? Date.now()
    }
    if (!old) db.prepare(`INSERT INTO model_configs(id,chat_provider,chat_model,embed_model,embed_dim,updated_at)
      VALUES('default',@chat_provider,@chat_model,@embed_model,@embed_dim,@updated_at)`).run(row)
    // A legacy snapshot without its own key used the inherited chat secret.
    // Only preserve that inheritance for the same upstream address.
    if (!old?.chat_key_enc && row.chat_key_enc) {
      db.prepare(`UPDATE model_config_history SET config_json=json_set(config_json,'$.chat_key_enc',?)
        WHERE json_type(config_json)='object' AND json_extract(config_json,'$.chat_key_enc') IS NULL
          AND json_extract(config_json,'$.chat_base_url') IS ?`).run(row.chat_key_enc, row.chat_base_url)
    }
    writeRow(db, row)
  }).immediate()
}

export function loadConfigFromDb(db: DB, base: Config): Config {
  const row = findRow(db)
  if (!row?.managed) return base
  const key = deriveKey(base.masterKey)
  const unseal = (v: string | null) => v ? decryptSecret(v, key) : undefined
  const required: string[] = JSON.parse(row.required_capabilities)
  return {
    ...base,
    // The chat proxy resolves the encrypted credential directly from the DB.
    chatProvider: row.chat_provider, chatModel: row.chat_model || undefined,
    chatBaseUrl: row.chat_base_url ?? undefined, chatKey: undefined,
    projectChatModels: JSON.parse(row.project_chat_models),
    embedModel: row.embed_model, embedDim: row.embed_dim,
    embedUrl: row.embed_url ?? undefined, embedKey: unseal(row.embed_key_enc),
    rerankEnabled: !!row.rerank_enabled, rerankModel: row.rerank_model ?? 'rerank-pro',
    rerankUrl: row.rerank_url ?? undefined, rerankKey: unseal(row.rerank_key_enc),
    vlmUseChat: !!row.vlm_use_chat, vlmModel: row.vlm_model ?? undefined,
    vlmUrl: row.vlm_url ?? undefined, vlmKey: unseal(row.vlm_key_enc),
    ocrUrl: row.ocr_url ?? undefined, ocrKey: unseal(row.ocr_key_enc),
    transcribeUrl: row.transcribe_url ?? undefined, transcribeKey: unseal(row.transcribe_key_enc),
    transcribeModel: row.transcribe_model, transcribeTimeoutMs: row.transcribe_timeout_ms,
    requireChat: required.includes('chat'), requireOcr: required.includes('kb_ocr'),
    requireVlm: required.includes('kb_vlm'), requireTranscription: required.includes('transcription')
  }
}

export function snapshotSettings(db: DB, actor: string): void {
  db.prepare('INSERT INTO model_config_history(id,config_json,gateway_json,actor_id,created_at) VALUES(?,?,?,?,?)')
    .run(randomUUID(), JSON.stringify(modelRow(db)), JSON.stringify(settings(db)), actor, Date.now())
}

const connectionFields: Record<CheckTarget, (keyof ModelRow)[]> = {
  chat: ['chat_provider', 'chat_model', 'chat_base_url', 'chat_key_enc'],
  embed: ['embed_model', 'embed_url', 'embed_key_enc', 'embed_dim'],
  rerank: ['rerank_enabled', 'rerank_model', 'rerank_url', 'rerank_key_enc']
}

/** Called inside the same transaction as client initialization and gateway restore. */
export function publishSettings(db: DB, next: ModelRow, actor: string): void {
  const current = modelRow(db)
  snapshotSettings(db, actor)
  // Restoring a pre-migration snapshot must not revive implicit Echo requirements.
  const required: string[] = JSON.parse(next.required_capabilities)
  next.required_capabilities = JSON.stringify(required.filter(name => name !== 'vlm' && name !== 'ocr'))
  const now = Date.now()
  const revision = settings(db).revision + 1
  for (const target of ['chat', 'embed', 'rerank'] as const) {
    const changed = connectionFields[target].some(field => current[field] !== next[field])
    next[`${target}_revision`] = changed ? revision : current[`${target}_revision`]
  }
  writeRow(db, { ...next, updated_by: actor, updated_at: now })
  db.prepare("UPDATE gateway_settings SET revision=?,updated_at=? WHERE id='default'").run(revision, now)
}

export function lastCheck(db: DB, target: CheckTarget, row = modelRow(db)) {
  return db.prepare(`SELECT success,http_status AS httpStatus,latency_ms AS latencyMs,message,created_at AS checkedAt
    FROM model_connection_checks WHERE target=? AND revision=? ORDER BY created_at DESC,rowid DESC LIMIT 1`)
    .get(target, row[`${target}_revision`]) ?? null
}
