import { createHmac, randomUUID } from 'node:crypto'
import type { Config } from '../config.js'
import type { DB } from '../db/index.js'
import { settings } from '../gateway/usage.js'
import { serviceHost } from '../kb/services/vlm.js'
import type { EffectiveChatConfig } from './chat-config.js'

export type ProbeStatus = 'verified' | 'unsupported' | 'temporary'
type Proof = { status: ProbeStatus; checkedAt: number; mainImages: number; id: string }
const day = 86_400_000
const temporaryDelay = 60_000

// One database per organization. Only the opaque revision leaves this process.
function identity(db: DB, cfg: Config, chat: EffectiveChatConfig) {
  const revision = db.prepare("SELECT chat_revision FROM model_configs WHERE id='default'").pluck().get()
  return createHmac('sha256', cfg.masterKey).update(JSON.stringify([
    'document-chat-v1', chat.source, chat.provider, chat.model, chat.baseUrl, chat.key, revision
  ])).digest('hex')
}

export function recordProbe(db: DB, cfg: Config, chat: EffectiveChatConfig, status: ProbeStatus, mainImages: number) {
  const now = Date.now()
  db.prepare(`DELETE FROM document_model_probes WHERE checked_at<=? OR (status='temporary' AND checked_at<=?)`)
    .run(now-day,now-temporaryDelay)
  db.prepare(`INSERT OR REPLACE INTO document_model_probes(identity,proof_id,status,main_images,checked_at)
    VALUES (?,?,?,?,?)`).run(identity(db,cfg,chat),randomUUID(),status,status === 'verified' ? mainImages : 0,now)
}

export function documentCapabilities(db: DB, cfg: Config, chat: EffectiveChatConfig) {
  const key = identity(db, cfg, chat)
  const now = Date.now()
  const usable = cfg.directDocumentVision && chat.configured
    ? db.prepare(`SELECT proof_id AS id,status,main_images AS mainImages,checked_at AS checkedAt
        FROM document_model_probes WHERE identity=? AND checked_at<=? AND checked_at>?
        AND (status<>'temporary' OR checked_at>?)`).get(key,now,now-day,now-temporaryDelay) as Proof | undefined
    : undefined
  const revision = createHmac('sha256', cfg.masterKey).update(JSON.stringify([
    key, usable?.id, settings(db).revision, cfg.documentPlanner, cfg.directDocumentVision, cfg.wordPageRender,
    cfg.projectEchoAnalysis, cfg.projectEchoDocuments, 'main-only-v1'
  ])).digest('hex')
  return { revision, model: chat.model, host: serviceHost(chat.baseUrl),
    status: usable?.status ?? 'unknown' as const, checkedAt: usable?.checkedAt,
    mainImages: usable?.mainImages ?? 0, scopedPdf: false }
}
