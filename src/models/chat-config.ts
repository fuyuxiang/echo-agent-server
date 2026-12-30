import type { Config } from '../config.js'
import { decryptSecret, deriveKey } from '../crypto.js'
import type { DB } from '../db/index.js'
import { arkAgentPlanBaseUrl, arkAgentPlanContextWindow, arkAgentPlanDefaultModel, arkAgentPlanModels, isArkAgentPlanBaseUrl } from './ark-agent-plan.js'

interface ChatConfigRow {
  chatProvider: string
  chatModel: string
  chatBaseUrl: string | null
  encryptedKey: string | null
  managed: number
}

export interface EffectiveChatConfig {
  provider: string
  model: string | null
  baseUrl: string
  key: string | null
  configured: boolean
  source: 'database' | 'environment' | 'none'
  credentialError: boolean
}

/** Resolve centrally configured credentials and an optional approved project model. */
export function resolveChatConfig(db: DB, cfg: Config, projectModelId?: string | null): EffectiveChatConfig {
  const row = db.prepare(
    `SELECT managed, chat_provider AS chatProvider,
            chat_model AS chatModel,
            chat_base_url AS chatBaseUrl,
            chat_key_enc AS encryptedKey
       FROM model_configs WHERE id = 'default'`
  ).get() as ChatConfigRow | undefined

  let key = row?.managed ? null : cfg.chatKey?.trim() || null
  let credentialError = false
  if (row?.encryptedKey) {
    try {
      key = decryptSecret(row.encryptedKey, deriveKey(cfg.masterKey)).trim() || null
    } catch {
      key = null
      credentialError = true
    }
  }

  const baseUrl = row
    ? row.chatBaseUrl?.trim() || 'https://api.openai.com/v1'
    : cfg.chatBaseUrl?.trim() || 'https://api.openai.com/v1'
  const arkPlan = isArkAgentPlanBaseUrl(baseUrl)
  const defaultModel = arkPlan ? arkAgentPlanDefaultModel
    : row?.chatModel?.trim() || (row?.managed ? null : cfg.chatModel?.trim() || null)
  const model = projectModelId == null ? defaultModel
    : projectModelId === defaultModel || cfg.projectChatModels.includes(projectModelId) ? projectModelId : null
  const source = row ? 'database' : defaultModel || key ? 'environment' : 'none'
  return {
    provider: arkPlan ? 'openai-compatible' : row?.chatProvider?.trim() || cfg.chatProvider,
    model,
    baseUrl: arkPlan ? arkAgentPlanBaseUrl : baseUrl.replace(/\/$/, ''),
    key,
    configured: !!model && !!key && !credentialError,
    source,
    credentialError
  }
}

export function desktopChatModels(chat: EffectiveChatConfig): { id: string; contextWindow?: number }[] {
  if (!chat.configured || !chat.model) return []
  return isArkAgentPlanBaseUrl(chat.baseUrl)
    ? arkAgentPlanModels.map(({ id }) => ({ id, contextWindow: arkAgentPlanContextWindow }))
    : [{ id: chat.model }]
}

/** Ids only. Approved project models use the organization's existing gateway. */
export function organizationProjectModels(db: DB, cfg: Config): string[] {
  const chat = resolveChatConfig(db, cfg)
  if (!chat.configured || !chat.model) return []
  return [...new Set([chat.model, ...cfg.projectChatModels])]
}

/** The proxy rewrites generic model names, while Ark exposes approved aliases. */
export function forwardedChatModel(chat: EffectiveChatConfig, selected: unknown) {
  if (!isArkAgentPlanBaseUrl(chat.baseUrl) || selected === undefined) return chat.model
  return arkAgentPlanModels.find(item => item.id === selected)?.upstreamId ?? null
}

export function documentConnections(db: DB, cfg: Config) {
  const chat = resolveChatConfig(db, cfg)
  const models = new Set(organizationProjectModels(db, cfg))
  for (const { id } of desktopChatModels(chat)) {
    const actual = forwardedChatModel(chat, id)
    if (actual) models.add(actual)
  }
  return [...models].map(model => ({ ...chat, model }))
}
