import { z } from 'zod'
import { ProjectModelId } from '../config.js'
import { encryptSecret } from '../crypto.js'
import { arkAgentPlanBaseUrl, arkAgentPlanDefaultModel, isArkAgentPlanBaseUrl } from './ark-agent-plan.js'
import type { ModelRow } from './model-settings.js'

export const officialBase = 'https://api.openai.com/v1'

const endpoint = z.string().trim().max(4096).refine(value => {
  if (!value) return true
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
}, '请填写不含凭据、查询参数和片段的 HTTP(S) 接口地址')
const name = z.string().trim().min(1).max(256)
const secret = z.string().trim().max(16384).optional()
const clear = z.boolean().optional()
const chat = {
  chatProvider: name.optional(), chatModel: z.unknown().optional(), chatBaseUrl: endpoint.optional(),
  chatKey: secret, clearCredential: clear,
  projectChatModels: z.array(ProjectModelId).max(40).optional()
}
const embed = {
  embedModel: name, embedDim: z.coerce.number().int().positive(),
  embedUrl: endpoint.optional(), embedKey: secret, clearEmbedKey: clear
}
const rerank = {
  rerankModel: z.string().trim().max(256).optional(), rerankEnabled: z.boolean().optional(),
  rerankUrl: endpoint.optional(), rerankKey: secret, clearRerankKey: clear
}
const advanced = {
  vlmUseChat: z.boolean().optional(), vlmModel: z.string().trim().max(256).optional(),
  vlmUrl: endpoint.optional(), vlmKey: secret, clearVlmKey: clear,
  ocrUrl: endpoint.optional(), ocrKey: secret, clearOcrKey: clear,
  transcribeUrl: endpoint.optional(), transcribeKey: secret, clearTranscribeKey: clear,
  transcribeModel: name.optional(), transcribeTimeoutMs: z.number().int().min(5000).max(1800000).optional(),
  requiredCapabilities: z.array(z.enum(['chat', 'kb_vlm', 'kb_ocr', 'transcription'])).optional()
}

const fields = { ...chat, ...embed, ...rerank, ...advanced }
const schemas = {
  chat: z.object({ section: z.literal('chat'), ...chat }).strict(),
  embed: z.object({ section: z.literal('embed'), ...embed }).strict(),
  rerank: z.object({ section: z.literal('rerank'), ...rerank }).strict(),
  advanced: z.object({ section: z.literal('advanced'), ...advanced }).strict(),
  // Older clients submit all model names together, without a section selector.
  all: z.object(fields)
}
const section = z.enum(['chat', 'embed', 'rerank', 'advanced'])
type Input = Partial<z.infer<typeof schemas.all>>

export function parseChanges(body: unknown, current: ModelRow, key: Buffer) {
  const selector = z.object({ section: section.optional() }).safeParse(body)
  if (!selector.success) throw new Error('请选择有效的配置区域')
  const target = selector.data.section ?? 'all'
  const result = schemas[target].safeParse(body)
  if (!result.success) throw new Error(result.error.issues[0]?.message || '参数错误')
  const v: Input = result.data
  const next = { ...current }
  let chatBaseUrl = v.chatBaseUrl
  if (target === 'chat' || target === 'all') {
    if (isArkAgentPlanBaseUrl(chatBaseUrl ?? current.chat_base_url)) {
      chatBaseUrl = arkAgentPlanBaseUrl
      next.chat_provider = 'openai-compatible'
      next.chat_model = arkAgentPlanDefaultModel
    } else {
      next.chat_provider = name.parse(v.chatProvider)
      next.chat_model = name.parse(v.chatModel)
    }
  }
  if (v.projectChatModels) next.project_chat_models = JSON.stringify([...new Set(v.projectChatModels)])
  if (v.embedModel !== undefined) next.embed_model = v.embedModel
  if (v.embedDim !== undefined) next.embed_dim = v.embedDim
  if (v.rerankModel !== undefined) next.rerank_model = v.rerankModel
  if (v.rerankEnabled !== undefined) next.rerank_enabled = Number(v.rerankEnabled)
  if (v.vlmUseChat !== undefined) next.vlm_use_chat = Number(v.vlmUseChat)
  if (v.vlmModel !== undefined) next.vlm_model = v.vlmModel || null
  if (v.transcribeModel !== undefined) next.transcribe_model = v.transcribeModel
  if (v.transcribeTimeoutMs !== undefined) next.transcribe_timeout_ms = v.transcribeTimeoutMs
  if (v.requiredCapabilities) next.required_capabilities = JSON.stringify([...new Set(v.requiredCapabilities)])

  // Blank means keep. Never forward an existing credential to a new origin.
  function updateConnection(kind: 'chat' | 'embed' | 'rerank' | 'vlm' | 'ocr' | 'transcribe',
    url: string | undefined, value: string | undefined, remove: boolean | undefined) {
    const address = kind === 'chat' ? 'chat_base_url' : `${kind}_url` as const
    const column = `${kind}_key_enc` as const
    if (url !== undefined) next[address] = url || null
    if (remove) next[column] = null
    else if (value) next[column] = encryptSecret(value, key)
    else if (current[column] && next[address] !== current[address]) {
      const origin = (address: string | null) => {
        if (!address) return kind === 'chat' ? new URL(officialBase).origin : null
        try { return new URL(address).origin } catch { return null }
      }
      if (origin(next[address]) !== origin(current[address])) {
        throw new Error('服务地址已变更，请重新填写对应的 API Key 或明确清除原密钥')
      }
    }
  }
  updateConnection('chat', chatBaseUrl, v.chatKey, v.clearCredential)
  updateConnection('embed', v.embedUrl, v.embedKey, v.clearEmbedKey)
  updateConnection('rerank', v.rerankUrl, v.rerankKey, v.clearRerankKey)
  updateConnection('vlm', v.vlmUrl, v.vlmKey, v.clearVlmKey)
  updateConnection('ocr', v.ocrUrl, v.ocrKey, v.clearOcrKey)
  updateConnection('transcribe', v.transcribeUrl, v.transcribeKey, v.clearTranscribeKey)
  if (target === 'rerank' && next.rerank_enabled && (!next.rerank_url || !next.rerank_model)) {
    throw new Error('启用检索精排需要接口地址和模型名称')
  }
  return next
}
