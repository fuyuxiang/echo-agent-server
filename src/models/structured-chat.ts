import { documentCapabilities } from './document-capabilities.js'
import { DOCUMENT_REQUEST_LIMIT, documentImageUsage, meteredFetch, QuotaError, settings, usageContext } from '../gateway/usage.js'
import { z } from 'zod'
import type { Config } from '../config.js'
import type { DB } from '../db/index.js'
import { resolveChatConfig } from './chat-config.js'

export interface StructuredChatRequest<T> {
  schema: z.ZodType<T>
  system: string
  user: string
  signal?: AbortSignal
  timeoutMs?: number
  projectModelId?: string | null
  documentRevision?: string
  images?: { label:string; bytes:Buffer; mime:string }[]
  onAccepted?: () => void
  onFailure?: (reason: 'quota' | 'timeout' | 'size') => void
}

/**
 * 调用服务端统一配置的聊天模型，并把结果约束为 JSON。
 *
 * 不依赖供应商特有的 response_format：不少“OpenAI-compatible”网关只实现
 * 了基础 chat/completions。服务端仍会从 Markdown fence 中提取 JSON，并用
 * Zod 做最终边界校验；任何网络、格式或 schema 错误都返回 null，由 Agentic
 * 工作流走确定性降级，绝不让模型输出直接进入检索或答案链路。
 */
export async function callStructuredChat<T>(
  db: DB,
  cfg: Config,
  request: StructuredChatRequest<T>
): Promise<T | null> {
  if(!usageContext.getStore())return usageContext.run({db,cfg},()=>callStructuredChat(db,cfg,request))
  const chat = resolveChatConfig(db, cfg, request.projectModelId)
  if (!chat.configured || !chat.key || !chat.model) return null

  const images = request.images ?? []
  if (images.length || request.documentRevision) {
    const caps = documentCapabilities(db, cfg, chat)
    if (caps.revision !== request.documentRevision || images.length > caps.mainImages) return null
  }
  const ctrl = new AbortController()
  const abortFromCaller = (): void => ctrl.abort()
  if (request.signal?.aborted) ctrl.abort()
  else request.signal?.addEventListener('abort', abortFromCaller, { once: true })
  const timer = setTimeout(() => ctrl.abort(), request.timeoutMs ?? cfg.agenticReasoningTimeoutMs)

  try {
    const maxTokens = settings(db).max_output_tokens
    const urls = images.map(image => 'data:' + image.mime + ';base64,' + image.bytes.toString('base64'))
    const userContent = images.length ? [{ type:'text', text:request.user }, ...images.flatMap(({label}, i) => [
      { type:'text', text:label }, { type:'image_url', image_url:{ url:urls[i] } }
    ])] : request.user
    const body = JSON.stringify({
      model:chat.model, temperature:0, max_tokens:maxTokens, stream:false,
      messages:[{role:'system',content:request.system},{role:'user',content:userContent}]
    })
    if (request.documentRevision && Buffer.byteLength(body) > DOCUMENT_REQUEST_LIMIT) {
      request.onFailure?.('size')
      return null
    }
    const response = await meteredFetch(`${chat.baseUrl}/chat/completions`, {
      method: 'POST', redirect:'error',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${chat.key}`
      },
      signal: ctrl.signal, body
    }, {source:usageContext.getStore()?.source === 'project_conversation' ? 'project_conversation' : 'knowledge_reasoning',
      model:chat.model, ...(images.length && documentImageUsage(body, urls, maxTokens))})
    if (!response.ok) {
      if (response.status === 429) request.onFailure?.('quota')
      await response.body?.cancel()
      return null
    }
    // HTTP acceptance is distinct from receiving valid, attributable observations.
    request.onAccepted?.()
    const json = await response.json() as {
      choices?: Array<{ message?: { content?: string | null } }>
    }
    const content = json.choices?.[0]?.message?.content
    if (!content) return null
    const parsed = extractJson(content)
    if (parsed === null) return null
    const validated = request.schema.safeParse(parsed)
    return validated.success ? validated.data : null
  } catch (error) {
    // 客户端取消必须继续向上传播，路由据此停止检索、生成和质量事件写入。
    if (request.signal?.aborted) throw error
    if (error instanceof QuotaError) request.onFailure?.('quota')
    else if (ctrl.signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) request.onFailure?.('timeout')
    return null
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', abortFromCaller)
  }
}

/** 从纯 JSON 或 ```json ... ``` 响应中提取第一个完整对象。 */
export function extractJson(content: string): unknown | null {
  const trimmed = content.trim()
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  const start = unfenced.indexOf('{')
  const end = unfenced.lastIndexOf('}')
  if (start < 0 || end < start) return null
  try {
    return JSON.parse(unfenced.slice(start, end + 1)) as unknown
  } catch {
    return null
  }
}
