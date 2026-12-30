import { recordProbe, documentCapabilities, type ProbeStatus } from './document-capabilities.js'
import { extractJson } from './structured-chat.js'
import type { Config } from '../config.js'
import type { EffectiveChatConfig } from './chat-config.js'
import { randomInt, randomUUID } from 'node:crypto'
import type { DB } from '../db/index.js'
import { meteredFetch } from '../gateway/usage.js'
import { modelRow, type CheckTarget } from './model-settings.js'
import { VECTOR_INDEX_DIM } from '../kb/vector-schema.js'
import { RERANK_TIMEOUT_MS } from './reranker.js'

export interface Connection {
  url: string
  model: string
  key?: string
}

function validateResponse(target: CheckTarget, body: any): string | null {
  if (target === 'chat') {
    return Array.isArray(body?.choices) && body.choices.some((c: any) => c?.message &&
      typeof c.message === 'object' && !Array.isArray(c.message))
      ? null : '上游未返回有效的对话消息'
  }
  if (target === 'embed') {
    const vector = body?.data?.[0]?.embedding
    if (!Array.isArray(body?.data) || body.data.length !== 1 ||
        !Array.isArray(vector) || !vector.every(Number.isFinite)) return '上游未返回有效的向量'
    return vector.length === VECTOR_INDEX_DIM ? null
      : `向量维度不符，接口返回 ${vector.length} 维，当前索引需要 ${VECTOR_INDEX_DIM} 维`
  }
  const results = body?.results
  return Array.isArray(results) && results.length > 0 && results.length <= 2 &&
    results.every(r => [0, 1].includes(r?.index) && Number.isFinite(r.relevance_score)) &&
    new Set(results.map(r => r.index)).size === results.length
    ? null : '精排结果缺少有效的文档序号或相关性分数'
}

export async function checkConnection(db: DB, target: CheckTarget, connection: Connection,
  revision: number, draft: boolean) {
  const { url, model, key } = connection
  const payload = {
    chat: { messages: [{ role: 'user', content: 'Reply OK' }], max_tokens: 16 },
    embed: { input: ['连接测试'] },
    rerank: { query: '报销', documents: ['差旅报销标准', '会议室预订'] }
  }
  const started = Date.now()
  let httpStatus: number | null = null
  let error: string | null
  try {
    const res = await meteredFetch(url, {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, ...payload[target] }),
      signal: AbortSignal.timeout(target === 'rerank' ? RERANK_TIMEOUT_MS * 4 : 20_000)
    }, { source: 'connection_test', model })
    httpStatus = res.status
    const body = await res.json().catch(() => null)
    error = res.ok ? validateResponse(target, body)
      : res.status === 429 ? '上游限流或额度不足'
      : [401, 403].includes(res.status) ? '上游凭证无效或没有模型权限'
      : '调用失败，请检查接口地址和模型名称'
  } catch {
    error = '请求未完成，请检查服务地址、网络、超时和额度'
  }
  const checkedAt = Date.now()
  const latencyMs = checkedAt - started
  const success = !error
  const message = error ?? (target === 'embed' ? `已返回 ${VECTOR_INDEX_DIM} 维向量`
    : target === 'rerank' ? (latencyMs > RERANK_TIMEOUT_MS ? `返回有效结果，但已超过实际检索的 ${RERANK_TIMEOUT_MS} ms 等待时间` : '已返回有效的精排结果')
    : '主模型文字对话验证成功')
  const stale = revision !== modelRow(db)[`${target}_revision`]
  if (!draft && !stale) {
    db.prepare(`INSERT INTO model_connection_checks(id,target,revision,success,http_status,latency_ms,message,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(randomUUID(), target, revision, Number(success), httpStatus, latencyMs, message, checkedAt)
  }
  return { target, success, httpStatus, latencyMs, message, revision, checkedAt, stale, draft }
}

export async function probeSample() {
  const { createCanvas } = await import('@napi-rs/canvas')
  const canvas = createCanvas(336, 160)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'
  ctx.fillRect(0, 0, 336, 160)
  const top = randomInt(2) === 0
  let text = top ? '上' : '下'
  for (let i = 0; i < 5; i++) {
    const color = randomInt(4)
    text += '红绿蓝黑'[color]
    ctx.fillStyle = ['red', 'green', 'blue', 'black'][color]
    ctx.fillRect(16 + 64 * i, top ? 16 : 96, 48, 48)
  }
  return { text, url: 'data:image/png;base64,' + canvas.toBuffer('image/png').toString('base64'), jpeg: () => canvas.toBuffer('image/jpeg', 95) }
}

// Explicit administrator action only. Neither the image keys nor the expected
// answer are taken from user data. Pixel values never appear in the prompt.
export async function probeDocuments(db: DB, cfg: Config, chat: EffectiveChatConfig,
  current: () => boolean) {
  const previous = documentCapabilities(db, cfg, chat)
  if (previous.status === 'temporary') return previous
  let mainImages = 0
  let status: ProbeStatus = 'unsupported'
  try {
    for (const count of [0, 1, 2]) {
      const samples: Awaited<ReturnType<typeof probeSample>>[] = []
      while (samples.length < count) {
        const sample = await probeSample()
        if (!samples.some(s => s.text === sample.text)) samples.push(sample)
      }
      const marker = randomUUID()
      const text = JSON.stringify({marker, task:'只返回 JSON。mode 为 general，answer 原样抄写 marker，factQuestion 留空。' +
        'observations 按图片顺序列出 {id:"probe-1",page:1,text:"位置与颜色"}，从 1 起逐图递增。' +
        'text 先写上或下表示色块在图片上半或下半，再从左至右各写一个色名（红、绿、蓝、黑），不要分隔。没有图则返回空数组。'})
      const content = count ? [{ type:'text', text }, ...samples.map(s => ({type:'image_url',image_url:{url:s.url}}))] : text
      if (!current()) return
      const res = await meteredFetch(chat.baseUrl + '/chat/completions', {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(20_000),
        headers:{'content-type':'application/json',authorization:'Bearer ' + chat.key},
        body:JSON.stringify({model:chat.model,max_tokens:512,temperature:0,stream:false,messages:[{role:'user',content}]})
      }, {source:'connection_test',model:chat.model!,estimatedTokens:Buffer.byteLength(text)+512+4096*count,
        units:{inputImages:count}})
      if (!res.ok) {
        await res.body?.cancel()
        if (res.status !== 400 && res.status !== 422) status = 'temporary'
        break
      }
      const reply = await res.json() as { choices?: Array<{message?: {content?: string}}> }
      const result = extractJson(reply.choices?.[0]?.message?.content ?? '') as Record<string, unknown> | null
      const observations = result?.observations
      if (result?.mode !== 'general' || result.answer !== marker || result.factQuestion !== '' ||
        !Array.isArray(observations) || observations.length !== count ||
        !samples.every(({text}, i) => observations[i]?.id === 'probe-' + (i+1) &&
          observations[i]?.page === i+1 && observations[i]?.text === text)) break
      if (count) { mainImages = count; status = 'verified' }
    }
  } catch { status = 'temporary' }
  if (!current()) return
  recordProbe(db, cfg, chat, status, status === 'verified' ? mainImages : 0)
  return documentCapabilities(db, cfg, chat)
}
