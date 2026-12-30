import { authenticateKey } from '../gateway/keys.js'
import { DOCUMENT_REQUEST_LIMIT, documentImageUsage, meteredFetch, usageContext, settings, QuotaError, UsageObserver } from '../gateway/usage.js'
import { LlmStreamDeadline, LlmStreamFailure, SseFrames, streamErrorFrame } from '../gateway/llm-stream.js'
import { once } from 'node:events'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ok, fail } from '../reply.js'
import type { AuthedRequest } from '../auth/jwt.js'
import { documentCapabilities } from '../models/document-capabilities.js'
import { desktopChatModels, forwardedChatModel, resolveChatConfig } from '../models/chat-config.js'

/**
 * OpenAI-compatible chat proxy.
 *
 * `/api/v1/llm/v1/chat/completions` is the canonical endpoint consumed by
 * echo-agent/OpenAI SDK and therefore returns upstream JSON/SSE unchanged.
 * `/api/v1/llm/chat` remains as an envelope-wrapped compatibility route.
 */

const OpenAiMessage = z
  .object({
    role: z.enum(['system', 'developer', 'user', 'assistant', 'tool'])
  })
  .catchall(z.unknown())

const DocumentMessages = z.array(z.object({
  role:z.enum(['system','developer','user']),
  content:z.union([z.string(),z.array(z.discriminatedUnion('type', [
    z.object({type:z.literal('text'),text:z.string()}).strict(),
    z.object({type:z.literal('image_url'),image_url:z.object({
      url:z.string().regex(/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+=*$/),detail:z.enum(['auto','high','low']).optional()
    }).strict()}).strict()
  ]))])
}).strict())

const ChatBody = z
  .object({
    model: z.string().optional(),
    messages: z.array(OpenAiMessage).min(1),
    stream: z.boolean().optional().default(false)
  })
  .catchall(z.unknown())

interface AppDeps {
  db: import('../db/index.js').DB
  cfg: import('../config.js').Config
}

function proxyError(
  reply: FastifyReply,
  openAiCompatible: boolean,
  status: number,
  code: number,
  message: string
): FastifyReply {
  if (!openAiCompatible) return reply.code(status).send(fail(code, message))
  return reply.code(status).send({
    error: { message, type: 'echo_proxy_error', code: String(code) }
  })
}

function requestTimeout(reply: FastifyReply, openAiCompatible: boolean, failure: LlmStreamFailure): FastifyReply {
  if (!openAiCompatible) return proxyError(reply, false, 504, 5041, failure.message)
  return reply.code(504).send({ error: failure.payload })
}

export function registerLlmRoutes(app: FastifyInstance): void {
  const { db, cfg } = app.deps as unknown as AppDeps

  const handler =
    (openAiCompatible: boolean, protocol = 'chat') => async (req: FastifyRequest, reply: FastifyReply) => {
      const parsed = (protocol === 'chat' ? ChatBody : z.object({stream:z.boolean().optional().default(false)}).catchall(z.unknown())).safeParse(req.body ?? {})
      if (!parsed.success) {
        return proxyError(
          reply,
          openAiCompatible,
          400,
          4001,
          `参数错误: ${parsed.error.issues[0]?.message ?? '未知'}`
        )
      }

      const m = resolveChatConfig(db, cfg)
      if (m.credentialError) {
        return proxyError(reply, openAiCompatible, 503, 5032, '服务端模型 Key 损坏')
      }
      if (!m.configured || !m.key || !m.model) {
        return proxyError(reply, openAiCompatible, 503, 5031, '服务端尚未完整配置聊天模型')
      }

      const policy = settings(db)
      if (!JSON.parse(policy.protocols).includes(protocol)) return proxyError(reply, openAiCompatible, 403, 4031, '该模型协议尚未启用')
      const paths:Record<string,string>={chat:'chat/completions',responses:'responses',anthropic:'messages',images:'images/generations',speech:'audio/speech'}
      if(['images','speech'].includes(protocol)){m.model=JSON.parse(policy.models_json)[protocol]??null;if(!m.model)return proxyError(reply,openAiCompatible,503,5031,'尚未配置此能力的上游模型')}
      const target = `${m.baseUrl}/${paths[protocol]}`
      const { extra, ...incoming } = parsed.data as typeof parsed.data & {
        extra?: Record<string, unknown>
      }
      const chatProtocol = ['chat', 'responses', 'anthropic'].includes(protocol)
      const upstreamModel = chatProtocol ? forwardedChatModel(m, incoming.model) : m.model
      if (!upstreamModel) return proxyError(reply, openAiCompatible, 400, 4001, '该模型不在组织可用模型列表中')
      const revision = req.headers['x-echo-document-revision']
      let imageUrls: string[] | undefined
      if (revision !== undefined) {
        const snapshot = documentCapabilities(db, app.deps.cfg, {...m, model:upstreamModel})
        const doc = DocumentMessages.safeParse(incoming.messages)
        if (!doc.success || extra || incoming.tools || incoming.functions) {
          return proxyError(reply, openAiCompatible, 400, 4001, '文档分析仅支持文字和内嵌页图')
        }
        imageUrls = doc.data.flatMap(message => typeof message.content === 'string' ? []
          : message.content.flatMap(part => part.type === 'image_url' ? [part.image_url.url] : []))
        if (protocol !== 'chat' || revision !== snapshot.revision || imageUrls.length > snapshot.mainImages) {
          return proxyError(reply, openAiCompatible, 409, 4091, '图文接收模型或能力已变化，请重新确认')
        }
      }
      const upstreamBody: Record<string, any> = {
        ...incoming,
        ...(extra ?? {}),
        // Server-side configuration is authoritative. This prevents a caller
        // from selecting an unapproved or unexpectedly expensive model.
        model: upstreamModel,
        stream: parsed.data.stream
      }

      const requested = Number(upstreamBody.max_completion_tokens ?? upstreamBody.max_output_tokens ?? upstreamBody.max_tokens ?? policy.max_output_tokens)
      if (protocol === 'chat' || protocol === 'anthropic') {
        const field = protocol === 'chat' && upstreamBody.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens'
        delete upstreamBody.max_completion_tokens; delete upstreamBody.max_tokens
        upstreamBody[field] = Math.min(policy.max_output_tokens, Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : policy.max_output_tokens)
      } else if (protocol === 'responses') upstreamBody.max_output_tokens = Math.min(policy.max_output_tokens, Number.isFinite(requested)&&requested>0?Math.floor(requested):policy.max_output_tokens)
      if(['images','speech'].includes(protocol))delete upstreamBody.stream
      if (protocol === 'chat' && parsed.data.stream) upstreamBody.stream_options = {...(upstreamBody.stream_options ?? {}),include_usage:true}
      const serialized = JSON.stringify(upstreamBody)
      const usage = imageUrls && documentImageUsage(serialized, imageUrls, upstreamBody.max_completion_tokens ?? upstreamBody.max_tokens)
      if (usage && usage.units.requestBytes > DOCUMENT_REQUEST_LIMIT) {
        return proxyError(reply, openAiCompatible, 413, 4131, '完整文档请求超过 2 MiB，请缩小范围')
      }
      app.audit(req, 'llm_chat', undefined, {
        model: upstreamBody.model,
        messages: Array.isArray(parsed.data.messages) ? parsed.data.messages.length : 0,
        stream: parsed.data.stream
      })

      const deadline = chatProtocol && parsed.data.stream ? new LlmStreamDeadline(app.deps.cfg) : undefined
      const streamObserver = deadline ? new UsageObserver(true) : undefined
      const ctrl = new AbortController()
      const signal = deadline?.signal ?? ctrl.signal
      const timer = deadline ? undefined : setTimeout(() => ctrl.abort(), 120_000)
      const abortOnDisconnect = (): void => {
        if (reply.raw.writableEnded) return
        if (deadline) deadline.abort('client_disconnected')
        else ctrl.abort()
      }
      reply.raw.once('close', abortOnDisconnect)

      try {
        let upstream: Response
        try {
          upstream = await meteredFetch(target, {
            method: 'POST',
            ...(revision !== undefined && {redirect:'error'}),
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${m.key}`,
              ...(protocol === 'anthropic' ? { 'x-api-key': m.key, 'anthropic-version': '2023-06-01' } : {})
            },
            body: serialized,
            signal
          }, {
            source: chatProtocol ? 'desktop_chat' : protocol,
            model: upstreamModel,
            protocol,
            streamObserver,
            units: protocol === 'images' ? { requestedImages: Number(upstreamBody.n ?? 1) }
              : protocol === 'speech' ? { inputCharacters: Array.from(String(upstreamBody.input ?? upstreamBody.text ?? '')).length }
                : undefined,
            ...usage
          })
        } catch (e) {
          if (reply.raw.destroyed) return reply
          if (e instanceof QuotaError) return proxyError(reply, openAiCompatible, 429, 4291, e.message)
          if (signal.reason instanceof LlmStreamFailure) {
            req.log.warn({ code: signal.reason.code }, 'LLM request timed out before response')
            return requestTimeout(reply, openAiCompatible, signal.reason)
          }
          const message = signal.aborted ? '上游请求超时或客户端已断开' : `上游不可达: ${(e as Error).message}`
          return proxyError(reply, openAiCompatible, 502, 5021, message)
        }

        const contentType = upstream.headers.get('content-type')
        if (!upstream.ok) {
          const bodyText = await upstream.text().catch(() => '')
          if (reply.raw.destroyed) return reply
          if (signal.reason instanceof LlmStreamFailure) {
            req.log.warn({ code: signal.reason.code }, 'LLM request timed out before response')
            return requestTimeout(reply, openAiCompatible, signal.reason)
          }
          if (!openAiCompatible) return reply.code(upstream.status).send(fail(upstream.status, bodyText.slice(0, 500)))
          try {
            return reply.code(upstream.status).send(JSON.parse(bodyText))
          } catch {
            return proxyError(reply, true, upstream.status, upstream.status, bodyText.slice(0, 500))
          }
        }

        if (!parsed.data.stream && !contentType?.includes('text/event-stream')) {
          try {
            const type = contentType ?? 'application/json'
            if (protocol === 'speech' && !type.includes('json')) return reply.header('content-type', type).send(Buffer.from(await upstream.arrayBuffer()))
            const body = await upstream.json()
            return reply.send(openAiCompatible ? body : ok(body))
          } catch {
            return proxyError(reply, openAiCompatible, 502, 5022, '上游响应格式不兼容')
          }
        }

        if (!upstream.body) return proxyError(reply, openAiCompatible, 502, 5022, '上游无响应体')
        const frames = streamObserver && (contentType?.includes('text/event-stream') ?? true) ? new SseFrames() : undefined
        reply.hijack()
        reply.raw.statusCode = upstream.status
        reply.raw.setHeader('content-type', contentType ?? 'text/event-stream; charset=utf-8')
        reply.raw.setHeader('cache-control', 'no-cache')
        reply.raw.setHeader('x-accel-buffering', 'no')
        const reader = upstream.body.getReader()
        try {
          for (;;) {
            const { value, done } = await reader.read()
            signal.throwIfAborted()
            if (done) {
              if (frames && !streamObserver?.terminal) throw new LlmStreamFailure('echo_upstream_stream_closed')
              break
            }
            const complete = frames ? frames.push(value) : value
            if (complete?.length && !reply.raw.write(complete)) {
              deadline?.waitForClient()
              await once(reply.raw, 'drain', { signal })
            }
            deadline?.waitForUpstream()
          }
        } catch (cause) {
          const reason = signal.reason ?? cause
          const failure = reason instanceof LlmStreamFailure ? reason : new LlmStreamFailure('echo_upstream_stream_error')
          if (frames && !streamObserver?.terminal && !reply.raw.destroyed && failure.code !== 'client_disconnected') {
            req.log.warn({ code: failure.code }, 'LLM response stream interrupted')
            reply.raw.write(streamErrorFrame(failure, protocol))
          }
          if (!deadline) ctrl.abort()
          await reader.cancel(failure).catch(() => {})
        } finally {
          reader.releaseLock()
          if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end()
        }
        return reply
      } finally {
        clearTimeout(timer)
        deadline?.close()
        reply.raw.off('close', abortOnDisconnect)
      }
    }

  const authenticate = async (req:FastifyRequest, reply:FastifyReply):Promise<void> => {
    const token=(req.headers.authorization?.replace(/^Bearer\s+/i,'') ?? String(req.headers['x-api-key']??''))
    if (/^[A-F0-9]{32}$/.test(token)) {
      const key=authenticateKey(db,token)
      if(!key) {reply.code(401).send({error:{message:'API Key 无效、已撤销或账号已停用',type:'authentication_error'}});return}
      ;(req as AuthedRequest).claims={sub:key.userId,role:key.role,tv:key.tv,device:key.deviceId??undefined}
      const ctx=usageContext.getStore();if(ctx){ctx.userId=key.userId;ctx.keyId=key.id;ctx.deviceId=key.deviceId??undefined}
    } else await app.authenticate(req,reply)
  }
  const routeOptions = {preHandler:authenticate,config:{rateLimit:false as const}}
  app.post('/api/v1/llm/chat', routeOptions, handler(false))
  app.post('/api/v1/llm/v1/chat/completions', routeOptions, handler(true))
  app.post('/api/v1/llm/v1/responses',routeOptions,handler(true,'responses'))
  app.post('/api/v1/llm/v1/messages',routeOptions,handler(true,'anthropic'))
  app.post('/api/v1/llm/v1/images/generations',routeOptions,handler(true,'images'))
  app.post('/api/v1/llm/v1/audio/speech',routeOptions,handler(true,'speech'))
  app.post('/api/v1/llm/v1/audio/transcriptions',routeOptions,async(req,reply)=>{
    const m=resolveChatConfig(db,app.deps.cfg),policy=settings(db),model=JSON.parse(policy.models_json).transcription
    if(!JSON.parse(policy.protocols).includes('transcription')||!model||!m.key)return proxyError(reply,true,503,5031,'音频转写尚未启用或配置')
    const form=new FormData();let hasFile=false;let bytes=0
    for await(const part of req.parts()){if(part.type==='file'){const data=await part.toBuffer();if(part.file.truncated)return proxyError(reply,true,413,4131,'文件超过上限');bytes=data.length;form.append('file',new Blob([new Uint8Array(data)],{type:part.mimetype}),part.filename);hasFile=true}else if(['language','prompt','response_format','temperature'].includes(part.fieldname))form.append(part.fieldname,String(part.value))}
    if(!hasFile)return proxyError(reply,true,400,4001,'缺少音频文件')
    form.append('model',model)
    try{const upstream=await meteredFetch(`${m.baseUrl}/audio/transcriptions`,{method:'POST',headers:{authorization:`Bearer ${m.key}`},body:form,signal:AbortSignal.timeout(120000)},{source:'transcription',protocol:'transcription',model,units:{inputBytes:bytes}});const buffer=Buffer.from(await upstream.arrayBuffer());return reply.code(upstream.status).header('content-type',upstream.headers.get('content-type')??'application/json').send(buffer)}catch(e){return proxyError(reply,true,e instanceof QuotaError?429:502,5021,e instanceof QuotaError?e.message:'音频上游调用失败')}
  })
  app.get('/api/v1/llm/document-capabilities', routeOptions, async (req, reply) => {
    const chat = resolveChatConfig(db, app.deps.cfg)
    const model = forwardedChatModel(chat, (req.query as {model?:string}).model)
    if (!chat.configured || !model || !JSON.parse(settings(db).protocols).includes('chat')) {
      return reply.code(409).send(fail(4091, '当前连接不可用'))
    }
    reply.header('cache-control', 'no-store')
    return reply.send(ok(documentCapabilities(db, app.deps.cfg, {...chat, model})))
  })
  app.get('/api/v1/llm/v1/models',routeOptions,async(_req,reply)=>{
    const m=resolveChatConfig(db,app.deps.cfg)
    const data = desktopChatModels(m).map(({ id }) => ({ id, object: 'model', created: 0, owned_by: 'echo' }))
    return reply.send({ object: 'list', data })
  })

  app.get('/api/v1/llm/health', { preHandler: app.authenticate }, async (_req, reply) => {
    const m = resolveChatConfig(db, cfg)
    return reply.send(
      ok({
        configured: m.configured,
        provider: m.provider,
        model: m.model,
        source: m.source,
        credentialError: m.credentialError
      })
    )
  })
}
