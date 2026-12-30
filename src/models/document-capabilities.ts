import { createHmac, randomUUID } from 'node:crypto'
import type { Config } from '../config.js'
import type { DB } from '../db/index.js'
import { settings } from '../gateway/usage.js'
import { serviceHost } from '../kb/services/vlm.js'
import type { EffectiveChatConfig } from './chat-config.js'

export type ProbeStatus = 'verified' | 'unsupported' | 'temporary'
type Proof = { status: ProbeStatus; checkedAt: number; mainImages: number; id: string }
const proofs = new WeakMap<DB, Map<string, Proof>>()

// One database per organization. Only the opaque revision leaves this process.
function identity(db: DB, cfg: Config, chat: EffectiveChatConfig) {
  const revision = db.prepare("SELECT chat_revision FROM model_configs WHERE id='default'").pluck().get()
  return createHmac('sha256', cfg.masterKey).update(JSON.stringify([
    'document-chat-v1', chat.source, chat.provider, chat.model, chat.baseUrl, chat.key, revision
  ])).digest('hex')
}

export function recordProbe(db: DB, cfg: Config, chat: EffectiveChatConfig, status: ProbeStatus, mainImages: number) {
  let cache = proofs.get(db)
  if (!cache) proofs.set(db, cache = new Map())
  for (const [key, proof] of cache) if (Date.now() - proof.checkedAt >= 86_400_000) cache.delete(key)
  cache.set(identity(db, cfg, chat), {status, mainImages, id: randomUUID(), checkedAt: Date.now()})
}

export function documentCapabilities(db: DB, cfg: Config, chat: EffectiveChatConfig) {
  const key = identity(db, cfg, chat)
  const proof = proofs.get(db)?.get(key)
  const usable = cfg.directDocumentVision && chat.configured && proof &&
    Date.now() - proof.checkedAt < (proof.status === 'temporary' ? 60_000 : 86_400_000) ? proof : undefined
  const revision = createHmac('sha256', cfg.masterKey).update(JSON.stringify([
    key, usable?.id, settings(db).revision, cfg.documentPlanner, cfg.directDocumentVision, cfg.wordPageRender,
    cfg.projectEchoAnalysis, cfg.projectEchoDocuments, cfg.vlmUseChat, cfg.vlmUrl, cfg.vlmModel, cfg.vlmKey, cfg.ocrUrl, cfg.ocrKey
  ])).digest('hex')
  return { revision, model: chat.model, host: serviceHost(chat.baseUrl),
    status: usable?.status ?? 'unknown' as const, checkedAt: usable?.checkedAt,
    mainImages: usable?.mainImages ?? 0, scopedPdf: false }
}
