import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { legacyModelConfig, loadConfig, testConfig } from '../src/config.js'
import { createUser } from '../src/dao/users.js'
import { migrate, openDb, type DB } from '../src/db/index.js'
import { resolveChatConfig } from '../src/models/chat-config.js'
import { modelRow } from '../src/models/model-settings.js'

let dir: string
let app: FastifyInstance
let db: DB
let headers: { authorization: string }
const base = '/api/v1/admin/model-config'
const get = async () => (await app.inject({ url: '/api/v1/model-config', headers })).json().data
const put = (payload: object) => app.inject({ method: 'PUT', url: base, headers, payload })
const check = (target: string, draft?: object) => app.inject({ method: 'POST', url: base + '/test', headers, payload: { target, draft } })
const history = () => app.inject({ url: base + '/history', headers })
const restore = (id: string) => app.inject({ method: 'POST', url: base + '/history/' + id + '/restore', headers })
const chat = { section: 'chat', chatProvider: 'openai-compatible', chatModel: 'chat-v1', chatBaseUrl: 'https://chat.example/v1' }
const embed = { section: 'embed', embedUrl: 'https://kb.example/v1/embeddings', embedModel: 'vec', embedDim: 1024 }
const rerank = { section: 'rerank', rerankUrl: 'https://rank.example/rerank', rerankModel: 'ranker', rerankEnabled: true }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'model-settings-'))
  db = openDb({ path: join(dir, 'models.db'), skipMigrate: true })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await app?.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

async function boot(legacy?: NodeJS.ProcessEnv) {
  migrate(db)
  const cfg = testConfig({ storageDir: dir })
  const id = (await createUser(db, { username: 'admin', password: 'test-password', role: 'admin' })).id
  app = buildApp({ db, cfg, serveWeb: false, legacyModels: () => legacyModelConfig(cfg, legacy ?? {}) })
  await app.ready()
  headers = { authorization: 'Bearer ' + app.jwt.sign({ sub: id, tv: 1, role: 'admin' }) }
}

it('imports a version 26 database with mixed settings once, including mounted secrets and project choices', async () => {
  const migrations = join(import.meta.dirname, '../src/db/migrations')
  for (const name of readdirSync(migrations).filter(f => f.endsWith('.sql')).sort().slice(0, 26)) {
    db.exec(readFileSync(join(migrations, name), 'utf8'))
  }
  db.pragma('user_version = 26')
  db.prepare(`INSERT INTO model_configs(id,chat_provider,chat_model,chat_base_url,embed_model,embed_dim,updated_at)
    VALUES('default','openai','db-model',NULL,'db-embed',1024,123)`).run()
  db.prepare(`INSERT INTO model_config_history(id,config_json,gateway_json,created_at)
    VALUES('old',?,(SELECT json_object('max_output_tokens',max_output_tokens,'protocols',protocols,'currency',currency)
      FROM gateway_settings WHERE id='default'),123)`).run(JSON.stringify({
    chat_provider: 'openai', chat_model: 'old-chat', chat_base_url: null, chat_key_enc: null, embed_model: 'old-embed', embed_dim: 1024
  }))
  writeFileSync(join(dir, 'echo_chat_key'), 'secret-chat\n')
  writeFileSync(join(dir, 'embed-key'), 'secret-embed\n')
  await boot({
    ECHO_LEGACY_SECRETS_DIR: dir, ECHO_CHAT_BASE_URL: 'https://ignored.example', ECHO_CHAT_MODEL: 'env-chat',
    ECHO_PROJECT_CHAT_MODELS: 'other-chat', ECHO_EMBED_MODEL: 'env-embed', ECHO_EMBED_URL: embed.embedUrl,
    ECHO_EMBED_KEY_FILE: join(dir, 'embed-key'), ECHO_RERANK_URL: rerank.rerankUrl, ECHO_RERANK_KEY: 'secret-rank',
    ECHO_OCR_URL: 'https://ocr.example', ECHO_OCR_KEY: 'secret-ocr', ECHO_REQUIRE_OCR: 'true',
    ECHO_VLM_URL: 'https://image.example', ECHO_VLM_MODEL: 'vision', ECHO_VLM_KEY: 'secret-vision',
    ECHO_TRANSCRIBE_URL: 'https://audio.example', ECHO_TRANSCRIBE_KEY: 'secret-audio', ECHO_TRANSCRIBE_TIMEOUT_MS: '60000'
  })
  const data = await get()
  expect(data).toMatchObject({ chatModel: 'db-model', chatBaseUrl: 'https://api.openai.com/v1', embedModel: 'db-embed',
    embedUrl: embed.embedUrl, rerankUrl: rerank.rerankUrl, vlmModel: 'vision', transcribeTimeoutMs: 60000,
    hasEmbedKey: true, hasRerankKey: true, hasOcrKey: true, hasVlmKey: true, hasTranscribeKey: true,
    projectChatModels: ['other-chat'], requiredCapabilities: ['chat'], updatedAt: 123 })
  expect(resolveChatConfig(db, app.deps.cfg, 'other-chat').key).toBe('secret-chat')
  expect(JSON.stringify(data)).not.toMatch(/secret-|_key_enc/)
  expect(JSON.stringify(modelRow(db))).not.toContain('secret-')
  expect((await put({ ...embed, embedKey: '' })).statusCode).toBe(200)
  expect(app.deps.cfg.embedKey).toBe('secret-embed')
  expect((await put({ section: 'advanced', ocrUrl: '', clearOcrKey: true, transcribeTimeoutMs: 50000 })).statusCode).toBe(200)
  expect((await put({ ...chat, clearCredential: true, projectChatModels: [] })).statusCode).toBe(200)
  await app.close()
  db.close()
  db = openDb({ path: join(dir, 'models.db') })
  const cfg = loadConfig({ ECHO_JWT_SECRET: testConfig().jwtSecret, ECHO_MASTER_KEY: testConfig().masterKey,
    ECHO_STORAGE_DIR: dir, ECHO_CHAT_KEY_FILE: '/missing', ECHO_EMBED_DIM: 'stale' })
  app = buildApp({ db, cfg, serveWeb: false, legacyModels: () => { throw new Error('unexpected legacy lookup') } })
  expect(await get()).toMatchObject({ chatModel: 'chat-v1', hasCredential: false, projectChatModels: [],
    ocrUrl: null, hasOcrKey: false, transcribeTimeoutMs: 50000, embedModel: 'vec' })
  expect(app.deps.cfg).toMatchObject({ embedKey: 'secret-embed', rerankKey: 'secret-rank', transcribeKey: 'secret-audio' })
  expect(resolveChatConfig(db, testConfig({ chatKey: 'stale' })).key).toBeNull()
  expect((await restore('old')).statusCode).toBe(200)
  expect(await get()).toMatchObject({chatModel:'old-chat', embedModel:'old-embed', embedUrl:embed.embedUrl, hasCredential:true})
  expect(resolveChatConfig(db, app.deps.cfg).key).toBe('secret-chat')
  expect(app.deps.cfg.embedKey).toBe('secret-embed')
})

it('validates real response formats per connection and never publishes a failed draft', async () => {
  await boot()
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body))
    const headers = new Headers(init.headers)
    if (url === embed.embedUrl) {
      expect(headers.get('authorization')).toBe('Bearer secret-embed')
      expect(payload.input).toHaveLength(1)
      return Response.json({ data: [{ embedding: Array(payload.model === 'vec' ? 1024 : 768).fill(0.1) }] })
    }
    if (url === rerank.rerankUrl) {
      expect(headers.has('authorization')).toBe(false)
      expect(payload.documents).toHaveLength(2)
      return Response.json({ results: [{ index: 0, relevance_score: 0.75 }] })
    }
    return Response.json({ choices: [{ message: { content: 'OK' } }] })
  })
  vi.stubGlobal('fetch', fetch)
  expect((await put({ ...embed, embedKey: 'secret-embed' })).statusCode).toBe(200)
  expect((await check('embed')).json().data.success).toBe(true)
  expect((await put({ ...chat, chatKey: 'secret-chat' })).statusCode).toBe(200)
  expect((await check('chat')).json().data.success).toBe(true)
  expect((await put(rerank)).statusCode).toBe(200)
  expect((await check('rerank')).json().data.success).toBe(true)
  expect((await check('embed', { ...embed, embedModel: 'wrong' })).json().data)
    .toMatchObject({ success: false, draft: true, message: expect.stringContaining('768') })
  expect((await get()).checks).toMatchObject({ chat: { success: 1 }, embed: { success: 1 }, rerank: { success: 1 } })
  expect((await get()).embedModel).toBe('vec')
  expect((await put({ ...rerank, rerankEnabled: false })).statusCode).toBe(200)
  expect(app.deps.reranker.crossEncoder).toBe(false)
  expect((await check('rerank')).statusCode).toBe(409)
  expect((await get()).checks).toMatchObject({ chat: { success: 1 }, embed: { success: 1 }, rerank: null })
  expect((await put({ ...embed, embedUrl: 'https://other.example/embeddings' })).statusCode).toBe(400)
  expect((await check('embed', { ...embed, embedUrl: 'https://other.example/embeddings' })).statusCode).toBe(400)
  expect((await put({ ...embed, embedUrl: 'file:///tmp/example' })).statusCode).toBe(400)
  expect((await put({ ...embed, chatKey: 'wrong-section' })).statusCode).toBe(400)
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('restores encrypted history atomically and reloads vision, OCR, transcription and search clients', async () => {
  await boot()
  await put({ ...chat, chatKey: 'secret-chat', projectChatModels: ['expert'] })
  await put({ ...embed, embedKey: 'secret-embed' })
  await put({ section: 'advanced', vlmUseChat: true, transcribeUrl: 'https://audio.example/stt',
    transcribeModel: 'test-asr', transcribeKey: 'secret-audio' })
  expect(app.deps.vlmClient.configured && app.deps.ocrClient.configured).toBe(true)
  const fetch = vi.fn(async () => Response.json({ choices: [{ message: { content: '图片描述' } }] }))
  vi.stubGlobal('fetch', fetch)
  expect(await app.deps.ocrClient.extractFromImage(Buffer.from('png'))).toBe('图片描述')
  expect(fetch).toHaveBeenCalledWith(chat.chatBaseUrl + '/chat/completions', expect.objectContaining({
    headers: expect.objectContaining({ authorization: 'Bearer secret-chat' })
  }))
  await put({ section: 'advanced', vlmUseChat: false, vlmUrl: 'https://image.example', vlmKey: 'secret-image',
    ocrUrl: 'https://ocr.example', ocrKey: 'secret-ocr', transcribeUrl: '', clearTranscribeKey: true })
  const id = db.prepare('SELECT id FROM model_config_history ORDER BY rowid DESC LIMIT 1').pluck().get() as string
  await put({ ...embed, clearEmbedKey: true, embedUrl: '' })
  expect(app.deps.embedder.semantic).toBe(false)
  expect(app.deps.transcriptionClient.configured).toBe(false)
  const records = await history()
  expect(records.body).not.toMatch(/_key_enc|secret-/)
  expect(JSON.stringify(db.prepare('SELECT * FROM model_config_history').all())).not.toContain('secret-')
  expect((await restore(id)).statusCode).toBe(200)
  expect(app.deps.cfg).toMatchObject({ embedKey: 'secret-embed', transcribeKey: 'secret-audio', vlmUseChat: true })
  expect(app.deps.embedder.semantic).toBe(true)
  expect(app.deps.transcriptionClient.model).toBe('test-asr')
  expect(app.deps.vlmClient.model).toBe(chat.chatModel)
  const before = modelRow(db)
  db.prepare("UPDATE model_config_history SET config_json=json_set(config_json,'$.embed_key_enc','invalid') WHERE id=?").run(id)
  expect((await restore(id)).statusCode).toBe(409)
  expect(modelRow(db)).toEqual(before)
  await new Promise(resolve => setImmediate(resolve))
  expect(JSON.stringify(db.prepare('SELECT detail FROM audit_logs').all())).not.toContain('secret-')
})

it('verifies structured text, one and two synthetic images only on explicit opt-in, invalidating a rotated key', async () => {
  const { probeAnswer } = await import('./documents/probe.js')
  await boot()
  await put({ ...chat, chatKey: 'secret-chat', projectChatModels: ['other'] })
  const verify = async () => {
    const revision = (await get()).revision
    return app.inject({ method:'POST', url:base + '/test-documents', headers, payload:{ model:'chat-v1', revision } })
  }
  const fetch = vi.fn(async (_url: string, init: RequestInit) => probeAnswer(JSON.parse(String(init.body))))
  vi.stubGlobal('fetch', fetch)
  expect((await verify()).statusCode).toBe(409)
  Object.assign(app.deps.cfg, { documentPlanner:true, directDocumentVision:true })
  const before = (await get()).documentModels
  expect(before[0]).toMatchObject({host:'chat.example',model:'chat-v1',mainImages:0,status:'unknown'})
  expect(fetch).not.toHaveBeenCalled()
  const result = (await verify()).json().data
  expect(result).toMatchObject({status:'verified',mainImages:2,scopedPdf:false})
  expect(result.revision).not.toBe(before[0].revision)
  expect(fetch).toHaveBeenCalledTimes(3)
  expect((await get()).documentModels[1]).toMatchObject({ model:'other', mainImages:0 })
  expect(JSON.stringify((await get()).documentModels)).not.toMatch(/secret|base64/)
  await put({ ...chat, chatKey: 'replaced' })
  expect((await get()).documentModels[0]).toMatchObject({status:'unknown',mainImages:0})
  fetch.mockImplementation(async (_, init) => probeAnswer(JSON.parse(String(init.body)), true))
  expect((await verify()).json().data).toMatchObject({status:'unsupported',mainImages:0})
  fetch.mockImplementation(async () => new Response(null, {status:429}))
  expect((await verify()).json().data).toMatchObject({status:'temporary',mainImages:0})
})

it('does not import forced Echo dependencies from the four legacy Compose keys or legacy flags', async () => {
  for (const name of ['chat','vlm','ocr','transcribe']) writeFileSync(join(dir,'echo_'+name+'_key'),'')
  await boot({ECHO_LEGACY_SECRETS_DIR:dir,ECHO_REQUIRE_OCR:'true',ECHO_REQUIRE_VLM:'true'})
  expect((await get()).requiredCapabilities).toEqual(['chat','transcription'])
  expect((await put({section:'advanced',requiredCapabilities:['chat','vlm']})).statusCode).toBe(400)
  expect((await put({section:'advanced',requiredCapabilities:['chat','kb_ocr']})).statusCode).toBe(200)
  expect(app.deps.cfg).toMatchObject({requireVlm:false,requireOcr:true})
})

it('migrates old implicit visual requirements once and preserves independent library usage', async () => {
  const migrations = join(import.meta.dirname, '../src/db/migrations')
  for (const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort().slice(0,38)) {
    db.exec(readFileSync(join(migrations,file),'utf8'))
  }
  db.pragma('user_version = 38')
  db.exec(`
    INSERT INTO model_configs(id,chat_provider,chat_model,embed_model,embed_dim,updated_at,managed,required_capabilities)
      VALUES('default','openai','chat','embed',1024,123,1,'["chat","ocr","vlm","transcription"]');
    INSERT INTO scopes VALUES ('s','org',NULL,'测试');
    INSERT INTO documents(id,scope_id,title,source_type,content_hash,created_at,updated_at)
      VALUES('d','s','test','pdf','hash',1,1);
    INSERT INTO model_calls(id,asset_id,source,model,protocol,started_at) VALUES ('c','d','ocr','ocr','ocr',1);
  `)
  await boot()
  expect((await get()).requiredCapabilities).toEqual(['chat','kb_ocr','transcription'])
  expect(db.prepare('SELECT required_capabilities FROM echo_legacy_readiness').pluck().get()).toBe('["chat","ocr","vlm","transcription"]')
  expect(app.deps.cfg).toMatchObject({requireOcr:true,requireVlm:false})
  migrate(db)
  expect(db.prepare('SELECT count(*) FROM echo_legacy_readiness').pluck().get()).toBe(1)
})

it('keeps only keyed synthetic verification across restart and distinguishes expiry, temporary and unsupported', async () => {
  const {documentCapabilities,recordProbe} = await import('../src/models/document-capabilities.js')
  await boot()
  await put({...chat,chatKey:'secret-chat',projectChatModels:['other']})
  const cfg = {...app.deps.cfg,directDocumentVision:true,documentPlanner:true}
  const read = (model?:string) => documentCapabilities(db,cfg,resolveChatConfig(db,cfg,model))
  const model = resolveChatConfig(db,cfg)
  expect(read().status).toBe('unknown')
  recordProbe(db,cfg,model,'verified',2)
  const proof = read()
  await app.close()
  db.close()
  db = openDb({path:join(dir,'models.db')})
  expect(read()).toEqual(proof)
  expect(read('other')).toMatchObject({status:'unknown',mainImages:0})
  expect(JSON.stringify(db.prepare('SELECT * FROM document_model_probes').all())).not.toMatch(/secret-chat|chat.example|chat-v1|base64/)
  db.exec('UPDATE document_model_probes SET checked_at=checked_at-86400000')
  expect(read()).toMatchObject({status:'unknown',mainImages:0})
  expect(read().revision).not.toEqual(proof.revision)
  recordProbe(db,cfg,model,'temporary',2)
  expect(read()).toMatchObject({status:'temporary',mainImages:0})
  db.exec('UPDATE document_model_probes SET checked_at=checked_at-60000')
  expect(read().status).toBe('unknown')
  recordProbe(db,cfg,model,'unsupported',2)
  expect(read()).toMatchObject({status:'unsupported',mainImages:0})
  db.exec('UPDATE model_configs SET chat_revision=chat_revision+1')
  expect(read()).toMatchObject({status:'unknown',mainImages:0})
})
