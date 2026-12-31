import { meteredFetch } from '../../gateway/usage.js'
/**
 * VLM caption 客户端。
 *
 * 图片/图表/PPT 页的"看图说话"能力 —— 用多模态模型生成 200 字内中文描述,
 * 落 modality='caption' chunk,作为可检索的语义索引。
 *
 * 可显式复用支持图片的主模型；默认保留独立 caption 接口和 MiniMax-M3 自动识别。
 *
 * 注入路径(app.ts)必须传 cfg,让 Deps 与 health 暴露与真实配置一致。
 */

import type { Config } from '../../config.js'
import type { EffectiveChatConfig } from '../../models/chat-config.js'
import { spawn } from 'node:child_process'

const CAPTION_PROMPT = '请用中文客观描述图片中的可见内容，并准确抄录清晰可读的文字。不要猜测看不清的内容。'

export class EmptyCaptionError extends Error {}

function responseText(value: unknown): string {
  if (typeof value === 'string') return value.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '').trim()
  if (Array.isArray(value)) return value.map((part) =>
    typeof part === 'object' && part !== null && 'text' in part ? responseText(part.text) : ''
  ).join('\n').trim()
  return ''
}

export async function imageForChat(buf: Buffer, mime: string, signal?: AbortSignal): Promise<{ bytes: Buffer; mime: string }> {
  if ((mime === 'image/png' || mime === 'image/jpeg') && buf.length <= 8 * 1024 * 1024) {
    return { bytes: buf, mime }
  }
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-v', 'error', '-i', 'pipe:0', '-frames:v', '1',
      '-vf', 'scale=1600:1600:force_original_aspect_ratio=decrease,format=yuvj420p',
      '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'
    ], { stdio: ['pipe', 'pipe', 'pipe'], signal })
    const parts: Buffer[] = []
    let size = 0
    let stderr = ''
    child.stdout.on('data', (part: Buffer) => {
      size += part.length
      if (size > 8 * 1024 * 1024) child.kill()
      else parts.push(part)
    })
    child.stderr.on('data', (part: Buffer) => { stderr += part.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      if (size > 8 * 1024 * 1024) reject(new Error('图片转换后仍超过 8MB'))
      else if (code !== 0 || size === 0) reject(new Error(`图片转换失败: ${stderr.slice(-200)}`))
      else resolve({ bytes: Buffer.concat(parts), mime: 'image/jpeg' })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(buf)
  })
}

export function serviceHost(url?: string | null) {
  if (!url) return undefined
  try { return new URL(url).host || undefined } catch { return undefined }
}

export interface VlmClient {
  readonly host?: string
  /** 是否已配置远端服务。用于 health 端点与诊断。 */
  readonly configured: boolean
  readonly model: string | null
  caption(buf: Buffer, mime: string, prompt?: string, maxTokens?: number, signal?: AbortSignal): Promise<string>
}

export function createVlmClient(
  cfg?: Config,
  warn?: (m: string) => void,
  chat?: EffectiveChatConfig
): VlmClient {
  const url = cfg?.vlmUrl
  const key = cfg?.vlmKey
  const model = cfg?.vlmModel
  if (chat?.configured && chat.key && chat.model && (cfg?.vlmUseChat || (!url && /minimax-m3/i.test(chat.model)))) {
    return {
      configured: true,
      model: chat.model,
      host: serviceHost(chat.baseUrl),
      async caption(buf: Buffer, mime: string, prompt = CAPTION_PROMPT, maxTokens = 1200, signal?: AbortSignal): Promise<string> {
        signal?.throwIfAborted()
        const image = await imageForChat(buf, mime, signal)
        signal?.throwIfAborted()
        const res = await meteredFetch(`${chat.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${chat.key}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            model: chat.model,
            stream: false,
            max_tokens: maxTokens,
            messages: [{ role: 'user', content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: `data:${image.mime};base64,${image.bytes.toString('base64')}` } }
            ] }]
          }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000)
        }, {source:'vision', model:chat.model ?? 'vision', units:{inputImages:1},
          // Reserve a page and its prompt, never the transport's Base64 character count.
          estimatedTokens: 4096 + Buffer.byteLength(prompt) + maxTokens})
        if (!res.ok) throw new Error(`主模型图片理解 API ${res.status}: ${(await res.text()).slice(0, 200)}`)
        const data = await res.json() as { choices?: Array<{ message?: { content?: unknown } }> }
        const text = responseText(data.choices?.[0]?.message?.content)
        if (!text) throw new EmptyCaptionError('主模型图片理解返回空文本')
        return text
      }
    }
  }
  if (!url || cfg?.vlmUseChat) {
    warn?.('独立知识库未配置图片理解。项目文件仍可保存原图')
    return {
      configured: false,
      model: model ?? null,
      caption: async () => { throw new Error('VLM 服务未配置') }
    }
  }
  return {
    configured: true,
    model: model ?? null,
    host: serviceHost(url),
    async caption(buf: Buffer, mime: string, _prompt?: string, maxTokens = 300, signal?: AbortSignal): Promise<string> {
      signal?.throwIfAborted()
      const form = new FormData()
      form.append('image', new Blob([new Uint8Array(buf)], { type: mime }), `image.${mime.split('/')[1] ?? 'png'}`)
      form.append('max_tokens', String(maxTokens))
      form.append('lang', 'zh')
      if (model) form.append('model', model)
      const res = await meteredFetch(url, {
        method: 'POST',
        headers: key ? { authorization: `Bearer ${key}` } : {},
        body: form, signal
      }, {source:'vision',model:cfg?.vlmModel??'vision',units:{inputImages:1}})
      if (!res.ok) throw new Error(`vlm API ${res.status}`)
      const j = (await res.json()) as { caption?: string; text?: string }
      const text = (j.caption ?? j.text ?? '').trim()
      if (!text) throw new EmptyCaptionError('vlm returned empty caption')
      return text
    }
  }
}
