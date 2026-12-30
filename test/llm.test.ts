import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { openDb, type DB } from '../src/db/index.js'
import { testConfig } from '../src/config.js'
import { buildApp } from '../src/app.js'
import { createUser } from '../src/dao/users.js'
import { ensureOrgScope } from '../src/server.js'
import { quotaUsage, recoverStaleCalls } from '../src/gateway/usage.js'
import { SseFrames } from '../src/gateway/llm-stream.js'

let db: DB
let app: FastifyInstance
let accessToken: string

beforeEach(async () => {
  db = openDb({ path: ':memory:' })
  ensureOrgScope(db)
  await createUser(db, {
    username: 'admin',
    password: 'admin-password',
    role: 'admin',
    clearance: 2
  })
  app = buildApp({ db, cfg: testConfig(), serveWeb: false })
  const login = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { username: 'admin', password: 'admin-password', deviceId: 'llm-test' }
  })
  accessToken = login.json().data.accessToken
  const configured = await app.inject({
    method: 'PUT',
    url: '/api/v1/admin/model-config',
    headers: { authorization: `Bearer ${accessToken}` },
    payload: {
      chatProvider: 'openai',
      chatModel: 'approved-model',
      chatBaseUrl: 'https://upstream.example/v1',
      chatKey: 'server-only-secret',
      embedModel: 'bge-m3',
      embedDim: 1024
    }
  })
  expect(configured.statusCode).toBe(200)
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await app.close()
  db.close()
})

describe('OpenAI-compatible LLM proxy', () => {
  it('health reads the configured snake_case row', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/llm/health',
      headers: { authorization: `Bearer ${accessToken}` }
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({
      configured: true,
      provider: 'openai',
      model: 'approved-model'
    })
  })

  it('preserves tools/tool_calls and returns raw OpenAI JSON', async () => {
    const upstream = {
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: 'approved-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }]
    }
    const fetchMock = vi.fn<typeof fetch>(async (_input, _init) =>
      new Response(JSON.stringify(upstream), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    const toolCalls = [
      { id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }
    ]
    const tools = [
      { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }
    ]
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/v1/chat/completions',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: {
        model: 'caller-must-not-override',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'inspect' }] },
          { role: 'assistant', content: null, tool_calls: toolCalls },
          { role: 'tool', tool_call_id: 'call-1', content: 'ok' }
        ],
        tools,
        tool_choice: 'auto',
        response_format: { type: 'json_object' },
        stream: false
      }
    })

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual(upstream)
    expect(res.json().data).toBeUndefined()
    const [url, init] = fetchMock.mock.calls[0]!
    expect(String(url)).toBe('https://upstream.example/v1/chat/completions')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer server-only-secret')
    const forwarded = JSON.parse(String(init?.body))
    expect(forwarded.model).toBe('approved-model')
    expect(forwarded.tools).toEqual(tools)
    expect(forwarded.messages[1].tool_calls).toEqual(toolCalls)
    expect(forwarded.response_format).toEqual({ type: 'json_object' })
  })

  it('keeps the legacy envelope without leaking the configured key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ choices: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      )
    )
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/llm/chat',
      headers: { authorization: `Bearer ${accessToken}` },
      payload: { messages: [{ role: 'user', content: 'hello' }] }
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual({ choices: [] })
    expect(res.body).not.toContain('server-only-secret')
  })
})

const startChatStream = () => app.inject({
  method: 'POST',
  url: '/api/v1/llm/v1/chat/completions',
  headers: { authorization: `Bearer ${accessToken}` },
  payload: { stream: true, messages: [{ role: 'user', content: 'mock SSE fixture' }] }
}).then(response => response)

const tokenFrame = 'data: {"choices":[{"delta":{"reasoning_content":"progress"}}]}\n\n'

async function mockStream() {
  const encoder = new TextEncoder()
  let start!: (signal: AbortSignal) => void
  const started = new Promise<AbortSignal>(resolve => { start = resolve })
  let upstream!: ReadableStreamDefaultController<Uint8Array>
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    const signal = init.signal as AbortSignal
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      }
    })
    start(signal)
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }))
  const response = startChatStream()
  const signal = await started
  await vi.advanceTimersByTimeAsync(0)
  return {
    response,
    signal,
    push: (text: string) => upstream.enqueue(encoder.encode(text)),
    close: () => upstream.close(),
    fail: () => upstream.error(new Error('mock socket reset'))
  }
}

describe('model SSE deadlines and accounting', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  })

  it('streams past 120s, 180s and 5 minutes while active and settles terminal usage', async () => {
    const fixedTimeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const ctrl = new AbortController()
      setTimeout(() => ctrl.abort(), ms)
      return ctrl.signal
    })
    const stream = await mockStream()
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(45_000)
      expect(stream.signal.aborted).toBe(false)
      stream.push(tokenFrame)
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(fixedTimeout).not.toHaveBeenCalledWith(180_000)
    recoverStaleCalls(db)
    expect(db.prepare('SELECT outcome FROM model_calls').get()).toEqual({ outcome: 'running' })
    expect(quotaUsage(db, { target_type: 'org', window: 'rolling', window_hours: 1, currency: 'CNY' }).concurrent).toBe(1)
    const terminal = 'data: {"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":30}}\n\ndata: [DONE]\n\n'
    stream.push(terminal)
    stream.close()
    const result = await stream.response
    expect(result.body).toBe(tokenFrame.repeat(8) + terminal)
    expect(db.prepare('SELECT outcome, accounting_state, total_tokens FROM model_calls').get())
      .toEqual({ outcome: 'succeeded', accounting_state: 'complete', total_tokens: 40 })
  })

  it('returns a structured HTTP timeout before upstream headers arrive', async () => {
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
      start()
      return new Promise<Response>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    }))
    const result = startChatStream()
    await started
    await vi.advanceTimersByTimeAsync(120_000)
    const response = await result
    expect(response.statusCode).toBe(504)
    expect(response.json().error.code).toBe('echo_upstream_first_byte_timeout')
    expect(db.prepare('SELECT error_code FROM model_calls').get()).toEqual({ error_code: 'echo_upstream_first_byte_timeout' })
  })

  it.each([
    ['first bytes', 'echo_upstream_first_byte_timeout'],
    ['idle', 'echo_upstream_idle_timeout'],
    ['abrupt close', 'echo_upstream_stream_closed'],
    ['socket error', 'echo_upstream_stream_error'],
    ['total deadline', 'echo_upstream_stream_deadline']
  ])('reports %s with a structured SSE error and no synthetic completion', async (mode, code) => {
    if (mode === 'total deadline') app.deps.cfg.llmStreamMaxMs = 8_000
    const stream = await mockStream()
    if (mode !== 'first bytes') {
      stream.push(tokenFrame + 'data: {"choices":[')
      await vi.advanceTimersByTimeAsync(0)
    }
    if (mode === 'abrupt close') stream.close()
    else if (mode === 'socket error') stream.fail()
    else await vi.advanceTimersByTimeAsync(mode === 'total deadline' ? 8_000 : 120_000)
    const response = await stream.response
    const frames = response.body.split('\n\n').filter(Boolean)
    const error = JSON.parse(frames.pop()!.slice(6))
    expect(error.error).toMatchObject({ code, type: 'echo_proxy_error' })
    expect(frames).toEqual(mode === 'first bytes' ? [] : [tokenFrame.trimEnd()])
    expect(db.prepare('SELECT outcome, error_code FROM model_calls').get()).toEqual({ outcome: 'interrupted', error_code: code })
  })

  it('keeps an already finished choice when its optional usage trailer stalls', async () => {
    const stream = await mockStream()
    const finished = 'data: {"choices":[{"finish_reason":"stop"}]}\n\n'
    stream.push(finished)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(120_000)
    expect((await stream.response).body).toBe(finished)
    expect(db.prepare('SELECT accounting_state, error_code FROM model_calls').get())
      .toEqual({ accounting_state: 'unknown', error_code: 'echo_upstream_idle_timeout' })
  })

  it('preserves SSE bytes at every split, including CRLF and multibyte text', () => {
    const bytes = Buffer.from(': ping\r\n\r\ndata: 中文\r\n\r\ndata: second\r\rdata: third\n\n')
    for (let split = 1; split < bytes.length; split++) {
      const frames = new SseFrames()
      const output = [frames.push(bytes.subarray(0, split)), frames.push(bytes.subarray(split))]
      expect(Buffer.concat(output.filter((frame): frame is Buffer => Boolean(frame)))).toEqual(bytes)
    }
  })
})

it('reports the actual forwarding model and blocks a stale document connection before any external call', async () => {
  const headers = { authorization: 'Bearer ' + accessToken }
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  Object.assign(app.deps.cfg, {documentPlanner:true,directDocumentVision:true})
  const url = '/api/v1/llm/document-capabilities?model=other'
  expect((await app.inject({url})).statusCode).toBe(401)
  const current = (await app.inject({url,headers})).json().data
  expect(current).toMatchObject({ model:'approved-model',host:'upstream.example',mainImages:0,status:'unknown' })
  expect(current.revision).toMatch(/^[a-f0-9]{64}$/)
  const invalid = await app.inject({url:'/api/v1/llm/v1/chat/completions', method:'POST',
    headers:{...headers,'x-echo-document-revision':'old'},
    payload:{ model:'other',messages:[{role:'user',content:'private'}] }})
  expect(invalid.statusCode).toBe(409)
  expect(fetch).not.toHaveBeenCalled()
})

it('accepts text-only document calls on unverified connections, rejecting images, external URLs and files', async () => {
  const headers = { authorization: 'Bearer ' + accessToken }
  const fetch = vi.fn(async () => Response.json({ choices:[] }))
  vi.stubGlobal('fetch', fetch)
  const revision = (await app.inject({url:'/api/v1/llm/document-capabilities',headers})).json().data.revision
  const send = (content:unknown) => app.inject({url:'/api/v1/llm/v1/chat/completions', method:'POST',
    headers:{...headers,'x-echo-document-revision':revision},
    payload:{ messages:[{role:'user',content}] }})
  expect((await send('text')).statusCode).toBe(200)
  expect((await send([{type:'image_url',image_url:{url:'data:image/png;base64,dGVzdA=='}}])).statusCode).toBe(409)
  expect((await send([{type:'image_url',image_url:{url:'https://other.example/image'}}])).statusCode).toBe(400)
  expect((await send([{type:'file',file_id:'file'}])).statusCode).toBe(400)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('reserves for two images independently of base64, checks final bytes, and keeps unanswered charges pending', async () => {
  const { recordProbe, documentCapabilities } = await import('../src/models/document-capabilities.js')
  const { resolveChatConfig } = await import('../src/models/chat-config.js')
  const cfg = app.deps.cfg
  cfg.directDocumentVision = true
  const chat = resolveChatConfig(db,cfg)
  recordProbe(db,cfg,chat,'verified',2)
  const headers = { authorization:'Bearer '+accessToken, 'x-echo-document-revision':documentCapabilities(db,cfg,chat).revision }
  const image = { type:'image_url', image_url:{ url:'data:image/png;base64,' + 'YWFh'.repeat(5000) } }
  const payload = (text:string) => ({messages:[{role:'user',content:[{type:'text',text},image,image]}],max_tokens:64})
  const send = (text:string) => app.inject({method:'POST',url:'/api/v1/llm/v1/chat/completions',headers,payload:payload(text)})
  const fetch = vi.fn(async (_url:string, _init:RequestInit) => Response.json({error:'no result'},{status:502}))
  vi.stubGlobal('fetch',fetch)
  const room = 2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(payload('')))
  expect((await send('x'.repeat(room))).statusCode).toBe(413)
  expect(fetch).not.toHaveBeenCalled()
  expect((await send('问题')).statusCode).toBe(502)
  const row = db.prepare('SELECT * FROM model_calls').get() as any
  expect(row.accounting_state).toBe('unknown')
  expect(row.reserved_tokens).toBeGreaterThan(2*4096)
  expect(row.reserved_tokens).toBeLessThan(10000)
  expect(JSON.parse(row.units_json)).toMatchObject({inputImages:2,requestBytes:Buffer.byteLength(String(fetch.mock.calls[0][1].body))})
  expect(fetch).toHaveBeenCalledTimes(1)
  db.prepare("INSERT INTO quota_rules(id,target_type,target_id,window,token_limit,currency,updated_at) VALUES('doc','org','','month',16000,'CNY',0)").run()
  expect((await send('问题')).statusCode).toBe(429)
  expect(fetch).toHaveBeenCalledTimes(1)
})
