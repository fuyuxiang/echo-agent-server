import { Agent, request } from 'node:http'
import { isAbsolute } from 'node:path'
import type { SlideIssue } from './slide-issues.js'

// One conversion slot per worker. Queue probes and user requests on the same socket.
const agent = new Agent({ maxSockets: 1, keepAlive: false })

const failures: Record<number, SlideIssue> = {
  408: 'conversion_timeout', 504: 'conversion_timeout', 413: 'pdf_limit',
  422: 'conversion_failed', 429: 'worker_busy', 501: 'office_missing', 507: 'temporary_storage'
}

// Only the deployment chooses this socket. No URLs, user-supplied paths or redirects.
export async function convertWithWorker(socketPath: string, data: Buffer, signal: AbortSignal, format: 'pptx' | 'docx' = 'pptx'): Promise<Buffer | SlideIssue> {
  if (!isAbsolute(socketPath)) return 'worker_unavailable'
  const timeout = AbortSignal.timeout(30_000)
  return new Promise<Buffer | SlideIssue>(resolve => {
    const req = request({
      socketPath, path: format === 'docx' ? '/convert/word' : '/convert', method: 'POST', agent,
      signal: AbortSignal.any([signal, timeout]),
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length }
    }, res => {
      const length = Number(res.headers['content-length'])
      const reject = (code: SlideIssue) => { resolve(code); res.destroy() }
      if (res.statusCode !== 200) return reject(failures[res.statusCode ?? 0] ?? 'worker_unavailable')
      if (length > 32 * 1024 * 1024) return reject('pdf_limit')
      if (!Number.isInteger(length) || length < 5 || res.headers['content-type'] !== 'application/pdf') return reject('worker_protocol')
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > length) return reject('worker_protocol')
        chunks.push(chunk)
      })
      res.once('error', () => resolve(timeout.aborted ? 'conversion_timeout' : 'worker_protocol'))
      res.once('end', () => {
        const pdf = Buffer.concat(chunks)
        resolve(size === length && pdf.subarray(0, 5).toString() === '%PDF-' ? pdf : 'worker_protocol')
      })
    })
    req.once('error', () => resolve(timeout.aborted ? 'conversion_timeout' : 'worker_unavailable'))
    req.end(data)
  })
}
