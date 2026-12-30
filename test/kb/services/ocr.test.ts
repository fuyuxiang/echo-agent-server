import { describe, it, expect, vi, afterEach } from 'vitest'
import { createOcrClient } from '../../../src/kb/services/ocr.js'
import { testConfig } from '../../../src/config.js'

describe('OCR cfg 注入', () => {
  it('cfg.ocrUrl 未设 → 明确不可用,configured=false', async () => {
    const c = createOcrClient(testConfig())
    expect(c.configured).toBe(false)
    await expect(c.extractFromImage(Buffer.from('xxx'))).rejects.toThrow('未配置')
  })

  it('cfg.ocrUrl 已设 → 走 fetch,configured=true', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ text: 'OCR 抽取的文本' }), { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)
    const c = createOcrClient(testConfig({
      ocrUrl: 'https://ocr.test/v1',
      ocrKey: 'ocr-secret'
    }))
    expect(c.configured).toBe(true)
    const text = await c.extractFromImage(Buffer.from('xxx'))
    expect(text).toBe('OCR 抽取的文本')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // POST + multipart
    const calls = fetchMock.mock.calls[0]
    expect(calls[0]).toBe('https://ocr.test/v1')
    const init = calls[1] as RequestInit
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ authorization: 'Bearer ocr-secret' })
    expect(init.body).toBeInstanceOf(FormData)
  })

  it('远端 5xx 抛错,不吞(上层决定降级)', async () => {
    const fetchMock = vi.fn(async () => new Response('upstream down', { status: 502 }))
    vi.stubGlobal('fetch', fetchMock)
    const c = createOcrClient(testConfig({ ocrUrl: 'https://ocr.test/v1' }))
    await expect(c.extractFromImage(Buffer.from('x'))).rejects.toThrow(/502/)
  })

  it('未配独立 OCR 时复用已配置的 M3 图片客户端', async () => {
    const caption = vi.fn(async () => '表格第一行')
    const c = createOcrClient(testConfig(), undefined, {
      configured: true, model: 'MiniMax-M3', caption
    })
    expect(c.configured).toBe(true)
    await expect(c.extractFromImage(Buffer.from('page'))).resolves.toBe('表格第一行')
    expect(caption).toHaveBeenCalledWith(Buffer.from('page'), 'image/png', expect.stringContaining('逐字识别'), 4096, undefined)
  })

  it('空白页不把模型的说明文字索引为文档内容', async () => {
    const c = createOcrClient(testConfig(), undefined, {
      configured: true, model: 'MiniMax-M3',
      async caption() { return '我没有看到您上传的文档图像。请重新上传。' }
    })
    await expect(c.extractFromImage(Buffer.from('blank'))).resolves.toBe('')
  })

  afterEach(() => vi.restoreAllMocks())
})

it('未注入服务时不从旧环境变量恢复已删除的配置', () => {
  vi.stubEnv('ECHO_OCR_URL', 'https://obsolete.example/v1')
  try {
    expect(createOcrClient().configured).toBe(false)
    expect(createOcrClient(testConfig()).configured).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})

it('preserves JPEG input when calling standalone OCR and cancels revoked requests', async () => {
  const fetchMock = vi.fn(async (_url:string,_init:RequestInit) => Response.json({text:'内容'}))
  vi.stubGlobal('fetch',fetchMock)
  try {
    const client = createOcrClient(testConfig({ocrUrl:'https://ocr.invalid'}))
    await client.extractFromImage(Buffer.of(1),'image/jpeg')
    const form = fetchMock.mock.calls[0][1].body as FormData
    expect((form.get('file') as File).type).toBe('image/jpeg')
    await expect(client.extractFromImage(Buffer.of(2),'image/jpeg',AbortSignal.abort())).rejects.toThrow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  } finally {vi.unstubAllGlobals()}
})
