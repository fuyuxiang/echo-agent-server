import { describe, it, expect, vi, afterEach } from 'vitest'
import { createVlmClient } from '../../../src/kb/services/vlm.js'
import { testConfig } from '../../../src/config.js'

describe('VLM cfg 注入', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('cfg.vlmUrl 未设 → 明确不可用,configured=false', async () => {
    const c = createVlmClient(testConfig())
    expect(c.configured).toBe(false)
    await expect(c.caption(Buffer.from('xxx'), 'image/png')).rejects.toThrow('未配置')
  })

  it('cfg.vlmUrl 已设 → 走 fetch,configured=true,带 Bearer 鉴权', async () => {
    let captured: Record<string, string> = {}
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      h.forEach((v, k) => (captured[k] = v))
      return new Response(JSON.stringify({ caption: '看图说话的结果' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const c = createVlmClient(
      testConfig({
        vlmUrl: 'https://vlm.test/v1',
        vlmKey: 'sk-vlm',
        vlmModel: 'vision-prod'
      })
    )
    expect(c.configured).toBe(true)
    const text = await c.caption(Buffer.from('xxx'), 'image/png')
    expect(text).toBe('看图说话的结果')
    expect(captured.authorization).toBe('Bearer sk-vlm')
    // FormData 含 max_tokens=300 / lang=zh
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(init.body).toBeInstanceOf(FormData)
    expect((init.body as FormData).get('model')).toBe('vision-prod')
    expect(c.model).toBe('vision-prod')
  })

  it('远端 5xx 抛错', async () => {
    const fetchMock = vi.fn(async () => new Response('upstream down', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    const c = createVlmClient(testConfig({ vlmUrl: 'https://vlm.test/v1' }))
    await expect(c.caption(Buffer.from('x'), 'image/png')).rejects.toThrow(/500/)
  })

  it('空 caption 抛错(占位兜底,不静默产出空索引)', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ caption: '  ' }), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    const c = createVlmClient(testConfig({ vlmUrl: 'https://vlm.test/v1' }))
    await expect(c.caption(Buffer.from('x'), 'image/png')).rejects.toThrow(/empty/)
  })

  it('caption 与 text 字段都尝试,text 兜底', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ text: '仅 text 字段' }), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    const c = createVlmClient(testConfig({ vlmUrl: 'https://vlm.test/v1' }))
    const text = await c.caption(Buffer.from('x'), 'image/png')
    expect(text).toBe('仅 text 字段')
  })

  it('不配 vlmKey 时不发 Authorization 头', async () => {
    let captured: Record<string, string> = {}
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers)
      h.forEach((v, k) => (captured[k] = v))
      return new Response(JSON.stringify({ caption: 'ok' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const c = createVlmClient(testConfig({ vlmUrl: 'https://vlm.test/v1' }))
    await c.caption(Buffer.from('x'), 'image/png')
    expect(captured.authorization).toBeUndefined()
  })

  it('复用 M3 聊天配置发送图片并去除思考文本', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '<think>分析图片</think>\n图片上有一张图表' } }]
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const client = createVlmClient(testConfig(), undefined, {
      provider: 'openai-compatible', model: 'MiniMax-M3', baseUrl: 'https://gateway.test/v1',
      key: 'chat-key', configured: true, source: 'database', credentialError: false
    })
    expect(client.configured).toBe(true)
    await expect(client.caption(Buffer.from('png'), 'image/png')).resolves.toBe('图片上有一张图表')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://gateway.test/v1/chat/completions')
    expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer chat-key' })
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.messages[0].content[1].image_url.url).toBe('data:image/png;base64,cG5n')
  })
})

it('未注入服务时不从旧环境变量恢复已删除的配置', () => {
  vi.stubEnv('ECHO_VLM_URL', 'https://obsolete.example/v1')
  try {
    expect(createVlmClient().configured).toBe(false)
    expect(createVlmClient(testConfig()).configured).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})

it('checks the request cancellation signal before sending vision data', async () => {
  const fetchMock = vi.fn(async () => Response.json({caption:'不应发送'}))
  vi.stubGlobal('fetch',fetchMock)
  try {
    const client = createVlmClient(testConfig({vlmUrl:'https://vision.invalid'}))
    await expect(client.caption(Buffer.of(1),'image/png','识图',100,AbortSignal.abort())).rejects.toThrow()
    expect(fetchMock).not.toHaveBeenCalled()
  } finally {vi.unstubAllGlobals()}
})
