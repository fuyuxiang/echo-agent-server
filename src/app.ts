import { registerProjectRoutes } from './routes/projects.js'
import { registerAdministrationRoutes } from './routes/administration.js'
import { registerSecurityCheckRoutes } from './routes/security-checks.js'
import { registerReviewLocks } from './operations/review-lock.js'
import { usageContext } from './gateway/usage.js'
import { registerGatewayAdminRoutes } from './routes/gateway-admin.js'
import { createParserHealth, createWordHealth } from './operations/document-health.js'
import { createSlideHealth } from './operations/slide-health.js'
import { registerOperationsRoutes } from './routes/operations.js'
import Fastify, { type FastifyInstance } from 'fastify'
import jwt from '@fastify/jwt'
import multipart from '@fastify/multipart'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import type { DB } from './db/index.js'
import type { Config } from './config.js'
import { initializeModelConfig, loadConfigFromDb } from './models/model-settings.js'
import { createEmbedder } from './models/embedder.js'
import { createReranker } from './models/reranker.js'
import { Retriever } from './kb/retrieve/index.js'
import { makeAuthenticate, LoginThrottle } from './auth/jwt.js'
import { makeAudit } from './audit.js'
import { FsStorage } from './kb/storage/index.js'
import { registerAuthRoutes } from './routes/auth.js'
import { registerRetrieveRoutes } from './routes/retrieve.js'
import { registerModelConfigRoutes } from './routes/model-config.js'
import { registerAdminRoutes } from './routes/admin.js'
import { registerDocsRoutes } from './routes/docs.js'
import { registerPromotionRoutes } from './routes/promotions.js'
import { registerLlmRoutes } from './routes/llm.js'
import { registerSyncRoutes } from './routes/sync.js'
import { registerQualityRoutes } from './routes/quality.js'
import { registerDocumentSubmissionRoutes } from './routes/document-submissions.js'
import { registerBootstrapRoutes } from './routes/bootstrap.js'
import { probeAntivirus } from './security/content-scanner.js'
import { registerKnowledgeAskRoutes } from './routes/knowledge-ask.js'
import { registerKnowledgeContextRoutes } from './routes/knowledge-context.js'
import { registerSkillRoutes } from './routes/skills.js'
import { registerOrganizationExpertRoutes } from './routes/organization-experts.js'
import { registerKnowledgeLibraryRoutes } from './routes/knowledge-library.js'
import { registerMcpRoutes } from './mcp.js'
import { registerWeb } from './web.js'
import { createOcrClient } from './kb/services/ocr.js'
import { createVlmClient } from './kb/services/vlm.js'
import { createTranscriptionClient } from './kb/services/transcription.js'
import type { Deps, ThrottleLike } from './types.js'
import { VECTOR_INDEX_DIM } from './kb/vector-schema.js'
import { ffmpegAvailable } from './kb/parsers/media.js'
import { resolveChatConfig } from './models/chat-config.js'

export interface BuildOptions {
  db: DB
  cfg: Config
  legacyModels?: () => Config
  /** 覆盖依赖,便于测试注入假实现。 */
  overrides?: Partial<Deps>
  /** 关闭静态托管。测试里不需要,也不该依赖 web/dist 是否已构建。 */
  serveWeb?: boolean
}

export function buildApp(opts: BuildOptions): FastifyInstance {
  const { db } = opts
  initializeModelConfig(db, opts.legacyModels ?? (() => opts.cfg))
  const cfg = loadConfigFromDb(db, opts.cfg)
  if (cfg.embedDim !== VECTOR_INDEX_DIM) {
    throw new Error(`嵌入维度 ${cfg.embedDim} 与当前向量索引维度 ${VECTOR_INDEX_DIM} 不一致，需要全量重建索引`)
  }
  const app = Fastify({
    logger: false,
    trustProxy: cfg.trustProxyHops > 0
      ? (_address: string, hop: number) => hop < cfg.trustProxyHops
      : false,
    // 上传走 multipart,JSON 体不需要很大;限制在此可挡住畸形大包。
    bodyLimit: 2 * 1024 * 1024
  })

  const warn = (m: string): void => {
    // eslint-disable-next-line no-console
    console.warn(`[echo-server] ${m}`)
  }

  const embedder = opts.overrides?.embedder ?? createEmbedder(cfg, warn)
  const reranker = opts.overrides?.reranker ?? createReranker(cfg, warn)
  const chatConfig = resolveChatConfig(db, cfg)
  const vlmClient = opts.overrides?.vlmClient ?? createVlmClient(cfg, warn, chatConfig)
  const ocrClient = opts.overrides?.ocrClient ?? createOcrClient(cfg, warn, vlmClient)
  const transcriptionClient = opts.overrides?.transcriptionClient
    ?? createTranscriptionClient(cfg, warn, chatConfig)
  const log = { warn }

  // Deps 在此构建,retriever / throttle 后续再补。原因:Retriever 内部持有
  // 同一份 deps 引用,PUT 替换 deps.embedder / deps.reranker 时,运行中的
  // Retriever(this.deps === deps)会自动看到新实例 —— 这就是"模型配置
  // 热加载不需要重建 Retriever"的核心机制。任何放在 Retriever 之外、不
  // 经由 deps 暴露的内部引用,都不会随之更新,这就是为什么要让它们共享
  // 同一个对象。
  const deps: Deps = {
    db,
    cfg,
    embedder,
    reranker,
    storage: opts.overrides?.storage ?? new FsStorage(cfg.storageDir),
    retriever: undefined as unknown as Retriever,
    ocrClient,
    vlmClient,
    transcriptionClient,
    throttle: undefined as unknown as ThrottleLike
  }
  deps.retriever =
    opts.overrides?.retriever ?? new Retriever(deps)
  // eval/CI 模式禁用登录限流:同一 IP+username 在 1 分钟内会跑过 5 次,
  // 内存限流会把 fixture 创建流程锁死。生产保留默认行为。
  deps.throttle =
    opts.overrides?.throttle ??
    (process.env.ECHO_DISABLE_LOGIN_THROTTLE === '1'
      ? { check: () => 0, recordFailure: () => undefined, recordSuccess: () => undefined }
      : new LoginThrottle())
  // 保留 overrides 整体覆盖能力(测试注入)。放在最后,使其优先级最高;
  // 但实际生产路径只通过 overrides 注入 retriever/throttle/storage,
  // 上述已赋值的字段不受 opts.overrides 影响。
  if (opts.overrides) Object.assign(deps, opts.overrides)

  app.addHook('onRequest', (req, _reply, done) => {
    usageContext.run({ db, cfg: deps.cfg, taskId: req.id, source: req.url.startsWith('/api/v1/knowledge') ? 'knowledge_ask' : undefined }, done)
  })
  app.decorate('deps', deps)
  app.decorate('audit', makeAudit(db, (e) => warn(`审计写入失败: ${String(e)}`)))

  // 安全中间件:helmet 给一组安全的默认响应头;CORS 仅允许显式白名单
  // origin;rate-limit 默认对所有路由启用,具体路由按 per-route 配置
  // 覆盖阈值。生产必须配 ECHO_CORS_ORIGINS,默认空表示"无跨域"。
  // 纯 HTTP 内网入口不能发送 upgrade-insecure-requests，否则浏览器会把
  // 同源 JS/CSS 改成 HTTPS 请求，页面拿到 200 后仍会因脚本加载失败而空白。
  const plainHttp = cfg.cookieSecure === false
  app.register(helmet, {
    strictTransportSecurity: plainHttp ? false : {},
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: plainHttp ? null : []
      }
    }
  })
  const corsOrigins = (cfg.corsOrigins ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  app.register(cors, {
    origin: corsOrigins.length > 0 ? corsOrigins : false,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']
  })
  // 默认限流:对所有路由启用 200/min,作为粗粒度保护;具体路由会在
  // registerRetrieveRoutes/registerAuthRoutes 内通过 per-route config
  // 覆盖到方案要求的阈值。
  app.register(rateLimit, {
    max: 200,
    timeWindow: '1 minute',
    // 匿名请求(无 Authorization)统一按 IP 限流;有 token 的请求在路由
    // 里按 sub 二次覆盖。这里不区分,保持简单。
    keyGenerator: (req) => req.ip
  })

  app.register(jwt, { secret: cfg.jwtSecret })
  app.register(multipart, { limits: { fileSize: cfg.maxUploadBytes, files: 1 } })
  app.decorate('authenticate', makeAuthenticate(db))

  const documents = cfg.projectEchoAnalysis && cfg.projectEchoDocuments
  const slideHealth = createSlideHealth(documents)
  const parserHealth = createParserHealth(documents)
  const wordHealth = createWordHealth(documents && cfg.documentPlanner && cfg.wordPageRender)
  app.get('/api/v1/health', async () => {
    // 暴露实际生效的模型能力。配置里写着 bge-m3 但跑的是占位实现时,
    // 从模型名看不出差别 —— 而两者的检索质量差一个量级。
    const ocrConfigured = deps.ocrClient.configured
    const vlmConfigured = deps.vlmClient.configured
    const transcriptionConfigured = deps.transcriptionClient.configured
    const ffmpeg = await ffmpegAvailable()
    const chat = resolveChatConfig(db, deps.cfg)
    const dimensionCompatible = deps.embedder.dim === VECTOR_INDEX_DIM
    const antivirusAvailable = cfg.antivirusHost
      ? await probeAntivirus({ ...cfg, antivirusTimeoutMs: Math.min(cfg.antivirusTimeoutMs, 1000) })
      : false
    const reasons: string[] = []
    if (!deps.embedder.semantic) reasons.push('embedding_unavailable')
    if (deps.cfg.rerankEnabled && !deps.reranker.crossEncoder) reasons.push('reranker_unavailable')
    if (!dimensionCompatible) reasons.push('embedding_dimension_mismatch')
    if (deps.cfg.requireChat && !chat.configured) reasons.push('chat_unavailable')
    if (deps.cfg.requireOcr && !ocrConfigured) reasons.push('ocr_unavailable')
    if (deps.cfg.requireVlm && !vlmConfigured) reasons.push('vlm_unavailable')
    if (deps.cfg.requireTranscription && !transcriptionConfigured) {
      reasons.push('transcription_unavailable')
    }
    if (deps.cfg.requireTranscription && !ffmpeg) reasons.push('ffmpeg_unavailable')
    if (cfg.antivirusRequired && !antivirusAvailable) reasons.push('antivirus_unavailable')
    const productionReady = reasons.length === 0
    return {
      ok: true,
      version: 1,
      schemaVersion: db.pragma('user_version', { simple: true }),
      documentPolicy: { mainOnly: true, planner: documents && cfg.documentPlanner },
      slideRender: slideHealth.current(),
      documentParse: parserHealth.current(),
      wordRender: wordHealth.current(),
      models: {
        embedder: deps.embedder.model,
        embedDim: deps.embedder.dim,
        vectorIndexDim: VECTOR_INDEX_DIM,
        dimensionCompatible,
        semantic: deps.embedder.semantic,
        reranker: deps.reranker.model,
        crossEncoder: deps.reranker.crossEncoder,
        chat: {
          configured: chat.configured,
          provider: chat.provider,
          model: chat.model,
          source: chat.source,
          credentialError: chat.credentialError,
          required: deps.cfg.requireChat
        },
        agentic: {
          configured: chat.configured,
          maxRounds: deps.cfg.agenticMaxRounds,
          maxQueries: deps.cfg.agenticMaxQueries,
          reasoningTimeoutMs: deps.cfg.agenticReasoningTimeoutMs,
          generationTimeoutMs: deps.cfg.agenticGenerationTimeoutMs
        },
        ocr: { configured: ocrConfigured },
        vlm: { configured: vlmConfigured, model: deps.vlmClient.model },
        transcription: {
          configured: transcriptionConfigured,
          model: deps.transcriptionClient.model,
          ffmpegAvailable: ffmpeg
        },
        antivirus: {
          configured: !!cfg.antivirusHost,
          required: cfg.antivirusRequired,
          available: antivirusAvailable
        },
        requirements: {
          chat: deps.cfg.requireChat,
          ocr: deps.cfg.requireOcr,
          vlm: deps.cfg.requireVlm,
          transcription: deps.cfg.requireTranscription,
          antivirus: cfg.antivirusRequired
        },
        productionReady,
        readinessReasons: reasons,
        mode: productionReady ? 'production' : 'degraded'
      }
    }
  })

  registerReviewLocks(app)
  registerAuthRoutes(app)
  registerBootstrapRoutes(app)
  registerProjectRoutes(app)
  registerRetrieveRoutes(app)
  registerKnowledgeAskRoutes(app)
  registerKnowledgeContextRoutes(app)
  registerModelConfigRoutes(app)
  registerAdminRoutes(app)
  registerDocsRoutes(app)
  registerDocumentSubmissionRoutes(app)
  registerSkillRoutes(app)
  registerOrganizationExpertRoutes(app)
  registerKnowledgeLibraryRoutes(app)
  registerPromotionRoutes(app)
  registerLlmRoutes(app)
  registerGatewayAdminRoutes(app)
  registerOperationsRoutes(app, {slideHealth, parserHealth, wordHealth})
  registerAdministrationRoutes(app)
  registerSecurityCheckRoutes(app)
  registerSyncRoutes(app)
  registerQualityRoutes(app)
  registerMcpRoutes(app, {
    db,
    // 复用 deps.retriever,与 /api/v1/retrieve 共一份实例,共享 embedder/
    // reranker 引用 —— PUT 替换 deps.embedder 时,MCP 工具链立刻看到。
    retriever: deps.retriever,
    config: cfg,
    embedder: deps.embedder,
    reranker: deps.reranker
  })

  // 静态资源放最后注册:它带 SPA 回退的 notFoundHandler,先注册会抢在
  // 真实接口之前接管请求。测试时可关闭以免加载不存在的构建产物。
  if (opts.serveWeb !== false) registerWeb(app, warn)

  return app
}
