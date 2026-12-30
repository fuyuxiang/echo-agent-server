import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { settings } from '../gateway/usage.js'
import { deviceKey, gatewayBaseUrl } from '../gateway/keys.js'
import { ok, fail } from '../reply.js'
import { decryptSecret, deriveKey } from '../crypto.js'
import { requireAdmin, type AuthedRequest } from '../auth/jwt.js'
import { loadConfigFromDb, lastCheck, modelRow, publishSettings, type ModelRow } from '../models/model-settings.js'
import { officialBase, parseChanges } from '../models/model-input.js'
import { checkConnection, probeDocuments, type Connection } from '../models/connection-check.js'
import { createEmbedder } from '../models/embedder.js'
import { createReranker } from '../models/reranker.js'
import { documentCapabilities } from '../models/document-capabilities.js'
import { documentConnections, desktopChatModels, resolveChatConfig } from '../models/chat-config.js'
import { arkAgentPlanBaseUrl, arkAgentPlanDefaultModel, isArkAgentPlanBaseUrl } from '../models/ark-agent-plan.js'
import { createVlmClient } from '../kb/services/vlm.js'
import { createOcrClient } from '../kb/services/ocr.js'
import { createTranscriptionClient } from '../kb/services/transcription.js'
import { VECTOR_INDEX_DIM } from '../kb/vector-schema.js'

const testSchema = z.object({
  target: z.enum(['chat', 'embed', 'rerank']).default('chat'),
  draft: z.record(z.string(), z.unknown()).optional()
}).strict()

export function registerModelConfigRoutes(app: FastifyInstance): void {
  const { db } = app.deps
  const masterKey = deriveKey(app.deps.cfg.masterKey)
  const admin = { preHandler: [app.authenticate, requireAdmin] }
  const actor = (req: FastifyRequest) => (req as AuthedRequest).claims.sub

  function publish(row: ModelRow, user: string, gateway?: string) {
    const clients = db.transaction(() => {
      publishSettings(db, row, user)
      if (gateway) {
        const g = JSON.parse(gateway)
        db.prepare(`UPDATE gateway_settings SET models_json=?,public_base_url=?,max_output_tokens=?,protocols=?,
          input_price=?,cached_price=?,output_price=?,currency=? WHERE id='default'`)
          .run(g.models_json ?? '{}', g.public_base_url, g.max_output_tokens, g.protocols,
            g.input_price, g.cached_price, g.output_price, g.currency)
      }
      const cfg = loadConfigFromDb(db, app.deps.cfg)
      const chat = resolveChatConfig(db, cfg)
      if (gateway && chat.credentialError) throw new Error('历史密钥无法解密')
      const vlmClient = createVlmClient(cfg, undefined, chat)
      return {
        cfg, embedder: createEmbedder(cfg), reranker: createReranker(cfg), vlmClient,
        ocrClient: createOcrClient(cfg, undefined, vlmClient),
        transcriptionClient: createTranscriptionClient(cfg, undefined, chat)
      }
    })()
    // Retriever and the ingestion worker both read this live object.
    Object.assign(app.deps, clients)
  }

  app.get('/api/v1/model-config', admin, async (_req, reply) => {
    const row = modelRow(db)
    const { cfg, embedder, reranker, vlmClient, ocrClient, transcriptionClient } = app.deps
    const chat = resolveChatConfig(db, cfg)
    const checks = {
      chat: lastCheck(db, 'chat', row), embed: lastCheck(db, 'embed', row), rerank: lastCheck(db, 'rerank', row)
    }
    const needsReindex = !!db.prepare(`SELECT 1 FROM documents WHERE status='ready'
      AND index_model_version IS NOT NULL AND index_model_version<>? LIMIT 1`).get(embedder.model)
    reply.header('cache-control', 'no-store')
    return reply.send(ok({
      configured: chat.configured, chatProvider: chat.provider, chatModel: chat.model, chatBaseUrl: chat.baseUrl,
      hasCredential: !!chat.key, credentialError: chat.credentialError, source: chat.source, proxied: true,
      projectChatModels: cfg.projectChatModels,
      documentModels: cfg.directDocumentVision ? documentConnections(db, cfg).map(item => documentCapabilities(db, cfg, item)) : undefined,
      embedModel: cfg.embedModel, embedDim: cfg.embedDim, embedUrl: row.embed_url, hasEmbedKey: !!row.embed_key_enc,
      rerankModel: cfg.rerankModel, rerankUrl: row.rerank_url, hasRerankKey: !!row.rerank_key_enc,
      rerankEnabled: cfg.rerankEnabled,
      vlmModel: row.vlm_model, vlmUrl: row.vlm_url, vlmUseChat: cfg.vlmUseChat, hasVlmKey: !!row.vlm_key_enc,
      ocrUrl: row.ocr_url, hasOcrKey: !!row.ocr_key_enc,
      transcribeUrl: row.transcribe_url, transcribeModel: cfg.transcribeModel, hasTranscribeKey: !!row.transcribe_key_enc,
      transcribeTimeoutMs: cfg.transcribeTimeoutMs, requiredCapabilities: JSON.parse(row.required_capabilities),
      updatedAt: row.updated_at, revision: settings(db).revision, connectionCheck: checks.chat, checks,
      runtime: {
        embedder: embedder.model, embedDim: embedder.dim, dimensionCompatible: embedder.dim === VECTOR_INDEX_DIM,
        semantic: embedder.semantic, needsReindex, reranker: reranker.model, crossEncoder: reranker.crossEncoder,
        productionReady: embedder.semantic && (!cfg.rerankEnabled || reranker.crossEncoder) && embedder.dim === VECTOR_INDEX_DIM,
        vlm: vlmClient.configured, ocr: ocrClient.configured, transcription: transcriptionClient.configured
      }
    }))
  })

  app.get('/api/v1/client/model-config', { preHandler: app.authenticate }, async (req, reply) => {
    const { cfg } = app.deps
    const chat = resolveChatConfig(db, cfg)
    const claims = (req as AuthedRequest).claims
    const issued = chat.configured ? deviceKey(db, cfg, claims.sub, claims.device ?? 'default') : null
    app.audit(req, 'model_config_download', 'default', {
      configured: chat.configured, model: chat.model, provider: chat.provider
    })
    reply.header('cache-control', 'no-store')
    return reply.send(ok({
      configured: chat.configured, chatProvider: 'openai-compatible', chatModel: chat.model,
      chatModels: desktopChatModels(chat),
      configRevision: settings(db).revision, chatBaseUrl: gatewayBaseUrl(db, `${req.protocol}://${req.host}`),
      chatKey: issued?.key ?? null, credentialId: issued?.id ?? null, proxied: true,
      credentialError: chat.credentialError, source: chat.source
    }))
  })

  app.put('/api/v1/admin/model-config', admin, async (req, reply) => {
    let row: ModelRow
    try {
      row = parseChanges(req.body, modelRow(db), masterKey)
    } catch (error) {
      return reply.code(400).send(fail(4001, (error as Error).message))
    }
    if (row.embed_dim !== VECTOR_INDEX_DIM) {
      return reply.code(409).send(fail(4092, `当前向量索引维度固定为 ${VECTOR_INDEX_DIM}，请先执行全量重建索引迁移`))
    }
    publish(row, actor(req))
    app.audit(req, 'config_change', 'default', {
      chatModel: row.chat_model, embedModel: row.embed_model, embedDim: row.embed_dim,
      rerankModel: row.rerank_model, vlmModel: row.vlm_model
    })
    return reply.send(ok({ updated: true }))
  })

  app.post('/api/v1/admin/model-config/test-documents', admin, async (req, reply) => {
    const parsed = z.object({model:z.string().min(1),revision:z.number().int().positive()}).strict().safeParse(req.body)
    if (!parsed.success) return reply.code(400).send(fail(4001, '验证参数错误'))
    const { model, revision } = parsed.data
    const { cfg } = app.deps
    const current = () => app.deps.cfg.directDocumentVision && settings(db).revision === revision
    const chat = documentConnections(db, cfg).find(item => item.model === model)
    const result = chat?.configured && current() && await probeDocuments(db, cfg, chat, current)
    if (!result) return reply.code(409).send(fail(4091, '当前连接未启用图文验证或配置已变化，请刷新'))
    app.audit(req, 'config_change', 'connection_test', { target:'document', status:result.status, mainImages:result.mainImages })
    return reply.send(ok(result))
  })

  app.post('/api/v1/admin/model-config/test', admin, async (req, reply) => {
    const parsed = testSchema.safeParse(req.body ?? {})
    if (!parsed.success) return reply.code(400).send(fail(4001, '测试参数错误'))
    const { target, draft } = parsed.data
    const current = modelRow(db)
    let row: ModelRow
    try {
      row = draft ? parseChanges({ ...draft, section: target }, current, masterKey) : current
    } catch (error) {
      return reply.code(400).send(fail(4001, (error as Error).message))
    }
    const arkPlan = target === 'chat' && isArkAgentPlanBaseUrl(row.chat_base_url)
    const connection: Connection = {
      url: target === 'chat' ? `${arkPlan ? arkAgentPlanBaseUrl : (row.chat_base_url || officialBase).replace(/\/$/, '')}/chat/completions`
        : row[`${target}_url`] || '',
      model: arkPlan ? arkAgentPlanDefaultModel : row[`${target}_model`] || ''
    }
    const encrypted = row[`${target}_key_enc`]
    try {
      if (encrypted) connection.key = decryptSecret(encrypted, masterKey)
    } catch {
      return reply.code(409).send(fail(4091, '已保存的密钥无法解密，请重新填写'))
    }
    if (!connection.model || !connection.url || (target === 'chat' && !connection.key) ||
      (target === 'rerank' && !row.rerank_enabled)) {
      return reply.code(409).send(fail(4091, '请先启用并填写完整的模型连接信息'))
    }
    const result = await checkConnection(db, target, connection, current[`${target}_revision`], !!draft)
    app.audit(req, 'config_change', 'connection_test', { target, success: result.success, httpStatus: result.httpStatus })
    return reply.send(ok(result))
  })

  app.post('/api/v1/admin/model-config/history/:id/restore', admin, async (req, reply) => {
    const { id } = req.params as { id: string }
    const snapshot = db.prepare('SELECT config_json, gateway_json FROM model_config_history WHERE id=?')
      .get(id) as { config_json: string; gateway_json: string } | undefined
    if (!snapshot) return reply.code(404).send(fail(4041, '配置历史不存在'))
    const old = JSON.parse(snapshot.config_json)
    if (!old) return reply.code(409).send(fail(4091, '此记录没有可恢复的数据库配置'))
    // Snapshots from before the migration only contain model names and chat settings.
    // Keep the independent endpoints and credentials that were absent at that time.
    const row: ModelRow = { ...modelRow(db), ...old }
    if (row.embed_dim !== VECTOR_INDEX_DIM) return reply.code(409).send(fail(4092, '历史配置与索引维度不兼容'))
    try {
      publish(row, actor(req), snapshot.gateway_json)
    } catch {
      return reply.code(409).send(fail(4091, '无法读取历史配置或解密密钥，当前配置未变更'))
    }
    app.audit(req, 'config_change', id, { modelConfigRestored: true })
    return reply.send(ok({ updated: true }))
  })
}
