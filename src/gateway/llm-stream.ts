import type { Config } from '../config.js'

const messages = {
  echo_upstream_first_byte_timeout: '等待模型开始响应超时',
  echo_upstream_idle_timeout: '模型长时间没有发送新内容',
  echo_upstream_stream_deadline: '模型请求达到最长运行时间',
  echo_upstream_stream_closed: '模型连接在回复完成前关闭',
  echo_upstream_stream_error: '读取模型流时连接中断',
  echo_upstream_invalid_sse: '模型返回了过大的流式事件',
  client_disconnected: '客户端连接已关闭',
  client_write_timeout: '等待客户端接收数据超时'
} as const

type FailureCode = keyof typeof messages

export class LlmStreamFailure extends Error {
  constructor(readonly code: FailureCode) {
    super(messages[code])
  }

  get payload() {
    return { type: 'echo_proxy_error', code: this.code, message: this.message }
  }
}

export class LlmStreamDeadline {
  private readonly controller = new AbortController()
  readonly signal = this.controller.signal
  private phaseTimer?: ReturnType<typeof setTimeout>
  private readonly totalTimer: ReturnType<typeof setTimeout>

  constructor(private readonly cfg: Config) {
    // Includes the connection, headers, and the first upstream body bytes.
    this.arm(cfg.llmStreamFirstByteMs, 'echo_upstream_first_byte_timeout')
    this.totalTimer = setTimeout(() => this.abort('echo_upstream_stream_deadline'), cfg.llmStreamMaxMs)
    this.totalTimer.unref()
  }

  private arm(ms: number, code: FailureCode): void {
    clearTimeout(this.phaseTimer)
    this.phaseTimer = setTimeout(() => this.abort(code), ms)
    this.phaseTimer.unref()
  }

  waitForUpstream(): void {
    this.arm(this.cfg.llmStreamIdleMs, 'echo_upstream_idle_timeout')
  }

  waitForClient(): void {
    this.arm(this.cfg.llmStreamIdleMs, 'client_write_timeout')
  }

  abort(code: FailureCode): void {
    this.controller.abort(new LlmStreamFailure(code))
  }

  close(): void {
    clearTimeout(this.phaseTimer)
    clearTimeout(this.totalTimer)
  }
}

/** Keep an unfinished frame private so a proxy error can start on a clean SSE boundary. */
export class SseFrames {
  private pending: Buffer[] = []
  private size = 0
  private lineHasBytes = false
  private afterCr = false
  private afterBoundaryCr = false

  push(chunk: Uint8Array): Buffer | undefined {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let boundary = 0
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i]
      if (this.afterCr) {
        this.afterCr = false
        if (byte === 10) {
          if (this.afterBoundaryCr) boundary = i + 1
          continue
        }
      }
      if (byte === 10 || byte === 13) {
        this.afterBoundaryCr = !this.lineHasBytes
        if (this.afterBoundaryCr) boundary = i + 1
        this.lineHasBytes = false
        this.afterCr = byte === 13
      } else {
        this.lineHasBytes = true
      }
    }
    let complete: Buffer | undefined
    if (boundary > 0) {
      complete = this.size ? Buffer.concat([...this.pending, bytes.subarray(0, boundary)]) : bytes.subarray(0, boundary)
      this.pending = []
      this.size = 0
    }
    if (boundary < bytes.length) {
      const remaining = bytes.subarray(boundary)
      this.size += remaining.length
      if (this.size > 4 * 1024 * 1024) throw new LlmStreamFailure('echo_upstream_invalid_sse')
      this.pending.push(remaining)
    }
    return complete
  }
}

export function streamErrorFrame(failure: LlmStreamFailure, protocol: string): string {
  const error = failure.payload
  if (protocol === 'anthropic') return `event: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n`
  if (protocol === 'responses') return `event: error\ndata: ${JSON.stringify({ type: 'error', code: error.code, message: error.message, error })}\n\n`
  return `data: ${JSON.stringify({ error })}\n\n`
}
