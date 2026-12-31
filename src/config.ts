import { z } from 'zod'
import { existsSync, readFileSync } from 'node:fs'

export const ProjectModelId = z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*$/)

const EnvBoolean = z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((value) => value === true || value === 'true' || value === '1')

// 启动即校验:缺失或格式错误的配置在 listen 之前失败,
// 而不是等到第一个请求打进来才炸。
const Schema = z.object({
  port: z.coerce.number().int().positive().default(8787),
  host: z.string().default('0.0.0.0'),
  dbPath: z.string().default('./data/echo.db'),
  storageDir: z.string().default('./data/storage'),
  modelDir: z.string().default('./data/models'),

  // 32 字节以上。用于签发/校验 JWT。
  jwtSecret: z.string().min(32, 'ECHO_JWT_SECRET 至少 32 字符'),
  // 加密模型 API Key 的主密钥。base64 解码后须为 32 字节(AES-256)。
  masterKey: z.string().min(1, 'ECHO_MASTER_KEY 必填'),

  accessTokenTtl: z.string().default('1h'),
  refreshTokenTtlMs: z.coerce.number().int().positive().default(30 * 24 * 3600_000),
  // HTTPS 部署默认使用 Secure refresh cookie；纯 HTTP 内网部署可显式关闭。
  cookieSecure: EnvBoolean.optional(),
  // 反向代理层数。直连默认为 0，避免客户端伪造 X-Forwarded-For；
  // 仅当后端端口限制在 loopback 时才应设为 1。
  trustProxyHops: z.coerce.number().int().min(0).max(4).default(0),

  embedDim: z.coerce.number().int().positive().default(1024),
  embedModel: z.string().default('embed-pro'),
  rerankModel: z.string().default('rerank-pro'),

  // 模型字段由数据库填充。旧部署仅在首次迁移时读取模型环境变量。
  chatProvider: z.string().default('openai-compatible'),
  chatModel: z.string().optional(),
  chatBaseUrl: z.string().optional(),
  chatKey: z.string().optional(),
  documentPlanner: EnvBoolean.default(false),
  directDocumentVision: EnvBoolean.default(false),
  wordPageRender: EnvBoolean.default(false),
  scopedFileInput: EnvBoolean.default(false),
  projectEchoAnalysis: EnvBoolean.default(false),
  projectEchoDocuments: EnvBoolean.default(false),
  projectTaskChatFiles: EnvBoolean.default(false),
  projectChatFilePromotion: EnvBoolean.default(true),
  projectTaskReplyFiles: EnvBoolean.default(true),
  projectSearchUrl: z.string().url().optional(),
  projectSearchKey: z.string().optional(),
  projectChatModels: z.array(ProjectModelId).max(40).default([]),

  // 远端嵌入/精排(不配则用本地 ONNX 或降级实现)
  embedUrl: z.string().optional(),
  embedKey: z.string().optional(),
  rerankEnabled: z.boolean().default(true),
  rerankUrl: z.string().optional(),
  rerankKey: z.string().optional(),

  // 可选的独立 OCR / VLM 服务。MiniMax-M3 聊天配置可作为默认视觉通道。
  ocrUrl: z.string().optional(),
  ocrKey: z.string().optional(),
  vlmUseChat: z.boolean().default(false),
  vlmUrl: z.string().optional(),
  vlmKey: z.string().optional(),
  vlmModel: z.string().optional(),

  // 可选的独立转写接口。MiniMax-M3 网关默认使用 /speech_to_text；视频
  // 先由 ffmpeg 抽取音轨。无转写能力时上传入口同步拒绝。
  transcribeUrl: z.string().optional(),
  transcribeKey: z.string().optional(),
  transcribeModel: z.string().default('whisper-1'),
  transcribeTimeoutMs: z.coerce.number().int().min(5_000).max(30 * 60_000).default(10 * 60_000),

  // 部署可按实际承诺的文件类型收紧 readiness。聊天是完整问答的核心，
  // 默认必须；OCR/VLM/音视频是可选能力，生产全功能模板会显式要求。
  requireChat: EnvBoolean.default(true),
  requireOcr: EnvBoolean.default(false),
  requireVlm: EnvBoolean.default(false),
  requireTranscription: EnvBoolean.default(false),

  // ClamAV clamd INSTREAM 扫描。生产将 required 设为 true 后，
  // 引擎不可用会故障关闭，不会把未扫描内容发布。
  antivirusHost: z.string().optional(),
  antivirusPort: z.coerce.number().int().min(1).max(65535).default(3310),
  antivirusRequired: EnvBoolean.default(false),
  antivirusTimeoutMs: z.coerce.number().int().min(500).max(120_000).default(30_000),

  maxUploadBytes: z.coerce.number().int().positive().default(200 * 1024 * 1024),
  // volatile 文档超过这个天数即在答案里标注"可能过时"
  staleDays: z.coerce.number().int().positive().default(90),

  // SQLite 在线备份。0 小时表示只保留迁移前备份、不启用周期任务。
  backupDir: z.string().default('./backups'),
  backupIntervalHours: z.coerce.number().int().min(0).max(24 * 30).default(24),
  backupRetention: z.coerce.number().int().min(1).max(365).default(14),

  initialAdminUser: z.string().default('admin'),
  initialAdminPassword: z.string().optional(),

  // CORS 白名单:逗号分隔的 origin。生产必须配置,留空则拒绝跨域,
  // 避免浏览器侧被任意来源访问。
  corsOrigins: z.string().optional(),

  // 限流阈值。覆盖方案 5.6:retrieve 60/min、llm 20/min、login 5/min。
  // 设置为 0 表示禁用该限流(测试/开发场景)。
  rateLimitRetrievePerMin: z.coerce.number().int().nonnegative().default(60),
  rateLimitLlmPerMin: z.coerce.number().int().nonnegative().default(20),
  rateLimitLoginPerMin: z.coerce.number().int().nonnegative().default(5),

  // Keep upstream waits below the bundled reverse proxy's 180s read timeout.
  llmStreamFirstByteMs: z.coerce.number().int().min(1_000).max(150_000).default(120_000),
  llmStreamIdleMs: z.coerce.number().int().min(1_000).max(150_000).default(120_000),
  llmStreamMaxMs: z.coerce.number().int().min(1_000).max(24 * 3600_000).default(30 * 60_000),

  // 受约束 Agentic RAG 的硬预算。即使模型要求继续搜索，也不能越过轮次、
  // 查询数和单次推理超时，避免提示注入或坏计划造成无限循环与成本失控。
  agenticMaxRounds: z.coerce.number().int().min(1).max(5).default(3),
  agenticMaxQueries: z.coerce.number().int().min(1).max(20).default(8),
  agenticReasoningTimeoutMs: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  agenticGenerationTimeoutMs: z.coerce.number().int().min(5_000).max(180_000).default(60_000),

  logLevel: z.string().default('info')
})

export type Config = z.infer<typeof Schema>

/** Docker/Kubernetes secrets can be mounted as files instead of appearing in
 * `docker inspect` output. Direct environment values remain supported for
 * local development and take precedence when both forms are present. */
function secretValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key]
  if (direct !== undefined && direct !== '') return direct
  const file = env[`${key}_FILE`]
  if (!file) return direct
  try {
    return readFileSync(file, 'utf8').trimEnd()
  } catch (error) {
    throw new Error(`无法读取 ${key}_FILE (${file}): ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Schema.safeParse({
    documentPlanner: env.ECHO_DOCUMENT_PLANNER,
    directDocumentVision: env.ECHO_DIRECT_DOCUMENT_VISION,
    wordPageRender: env.ECHO_WORD_PAGE_RENDER,
    scopedFileInput: env.ECHO_SCOPED_FILE_INPUT,
    projectEchoAnalysis: env.ECHO_PROJECT_ANALYSIS,
    projectEchoDocuments: env.ECHO_PROJECT_ANALYSIS_DOCUMENTS,
    projectTaskChatFiles: env.ECHO_PROJECT_TASK_CHAT_FILES,
    projectChatFilePromotion: env.ECHO_PROJECT_CHAT_FILE_PROMOTION,
    projectTaskReplyFiles: env.ECHO_PROJECT_TASK_REPLY_FILES,
    projectSearchUrl: env.ECHO_PROJECT_SEARCH_URL || undefined,
    projectSearchKey: secretValue(env, 'ECHO_PROJECT_SEARCH_KEY'),
    port: env.ECHO_PORT,
    host: env.ECHO_HOST,
    dbPath: env.ECHO_DB_PATH,
    storageDir: env.ECHO_STORAGE_DIR,
    modelDir: env.ECHO_MODEL_DIR,
    jwtSecret: secretValue(env, 'ECHO_JWT_SECRET'),
    masterKey: secretValue(env, 'ECHO_MASTER_KEY'),
    accessTokenTtl: env.ECHO_ACCESS_TTL,
    refreshTokenTtlMs: env.ECHO_REFRESH_TTL_MS,
    cookieSecure: env.ECHO_COOKIE_SECURE,
    trustProxyHops: env.ECHO_TRUST_PROXY_HOPS,
    antivirusHost: env.ECHO_ANTIVIRUS_HOST,
    antivirusPort: env.ECHO_ANTIVIRUS_PORT,
    antivirusRequired: env.ECHO_ANTIVIRUS_REQUIRED,
    antivirusTimeoutMs: env.ECHO_ANTIVIRUS_TIMEOUT_MS,
    maxUploadBytes: env.ECHO_MAX_UPLOAD_BYTES,
    staleDays: env.ECHO_STALE_DAYS,
    backupDir: env.ECHO_BACKUP_DIR,
    backupIntervalHours: env.ECHO_BACKUP_INTERVAL_HOURS,
    backupRetention: env.ECHO_BACKUP_RETENTION,
    initialAdminUser: env.ECHO_ADMIN_USER,
    initialAdminPassword: secretValue(env, 'ECHO_ADMIN_PASSWORD'),
    corsOrigins: env.ECHO_CORS_ORIGINS,
    rateLimitRetrievePerMin: env.ECHO_RATE_LIMIT_RETRIEVE,
    rateLimitLlmPerMin: env.ECHO_RATE_LIMIT_LLM,
    rateLimitLoginPerMin: env.ECHO_RATE_LIMIT_LOGIN,
    llmStreamFirstByteMs: env.ECHO_LLM_STREAM_FIRST_BYTE_MS,
    llmStreamIdleMs: env.ECHO_LLM_STREAM_IDLE_MS,
    llmStreamMaxMs: env.ECHO_LLM_STREAM_MAX_MS,
    agenticMaxRounds: env.ECHO_AGENTIC_MAX_ROUNDS,
    agenticMaxQueries: env.ECHO_AGENTIC_MAX_QUERIES,
    agenticReasoningTimeoutMs: env.ECHO_AGENTIC_REASONING_TIMEOUT_MS,
    agenticGenerationTimeoutMs: env.ECHO_AGENTIC_GENERATION_TIMEOUT_MS,
    logLevel: env.ECHO_LOG_LEVEL
  })

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n')
    throw new Error(`配置校验失败:\n${issues}`)
  }
  if (parsed.data.antivirusRequired && !parsed.data.antivirusHost) {
    throw new Error('配置校验失败:\n  - antivirusHost: ECHO_ANTIVIRUS_REQUIRED=true 时必须配置 ECHO_ANTIVIRUS_HOST')
  }
  return parsed.data
}

/** 开发/测试用配置。生产走 loadConfig。 */
export function testConfig(over: Partial<Config> = {}): Config {
  return {
    ...Schema.parse({
      jwtSecret: 'test-secret-at-least-32-characters-long',
      masterKey: Buffer.alloc(32, 7).toString('base64'),
      projectEchoDocuments: true,
      projectTaskChatFiles: true,
      dbPath: ':memory:'
    }),
    ...over
  }
}

/** Only called before model_configs.managed is set. Older Compose deployments
 * stored model keys alongside the deployment secrets. Missing files in that
 * optional directory are normal on fresh installations. */
export function legacyModelConfig(base: Config, env: NodeJS.ProcessEnv = process.env): Config {
  // The previous Compose file forced these four checks on, overriding .env.
  // Preserve chat/transcription readiness. Independent library services need
  // explicit opt-in even when all four old secret files still exist.
  const oldCompose = env.ECHO_LEGACY_SECRETS_DIR && ['chat', 'vlm', 'ocr', 'transcribe'].every(
    name => existsSync(env.ECHO_LEGACY_SECRETS_DIR + '/echo_' + name + '_key')
  )
  const legacyKey = (name: string) => {
    const value = secretValue(env, name)
    if (value || env[name + '_FILE'] || !env.ECHO_LEGACY_SECRETS_DIR) return value
    const path = env.ECHO_LEGACY_SECRETS_DIR + '/' + name.toLowerCase()
    return existsSync(path) ? readFileSync(path, 'utf8').trimEnd() : undefined
  }
  return Schema.parse({
    ...base,
    embedDim: env.ECHO_EMBED_DIM,
    embedModel: env.ECHO_EMBED_MODEL,
    rerankModel: env.ECHO_RERANK_MODEL,
    chatProvider: env.ECHO_CHAT_PROVIDER,
    chatModel: env.ECHO_CHAT_MODEL,
    chatBaseUrl: env.ECHO_CHAT_BASE_URL,
    chatKey: legacyKey('ECHO_CHAT_KEY'),
    projectChatModels: env.ECHO_PROJECT_CHAT_MODELS?.split(',').map(model => model.trim()).filter(Boolean),
    embedUrl: env.ECHO_EMBED_URL,
    embedKey: legacyKey('ECHO_EMBED_KEY'),
    rerankUrl: env.ECHO_RERANK_URL,
    rerankKey: legacyKey('ECHO_RERANK_KEY'),
    ocrUrl: env.ECHO_OCR_URL,
    ocrKey: legacyKey('ECHO_OCR_KEY'),
    vlmUrl: env.ECHO_VLM_URL,
    vlmKey: legacyKey('ECHO_VLM_KEY'),
    vlmModel: env.ECHO_VLM_MODEL,
    transcribeUrl: env.ECHO_TRANSCRIBE_URL,
    transcribeKey: legacyKey('ECHO_TRANSCRIBE_KEY'),
    transcribeModel: env.ECHO_TRANSCRIBE_MODEL,
    transcribeTimeoutMs: env.ECHO_TRANSCRIBE_TIMEOUT_MS,
    requireChat: oldCompose ? true : env.ECHO_REQUIRE_CHAT,
    requireOcr: env.ECHO_KB_REQUIRE_OCR,
    requireVlm: env.ECHO_KB_REQUIRE_VLM,
    requireTranscription: oldCompose ? true : env.ECHO_REQUIRE_TRANSCRIPTION,
  })
}

export { loadConfigFromDb } from './models/model-settings.js'
