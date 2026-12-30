import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { join } from 'node:path'
import JSZip from 'jszip'
import { afterEach, expect, it, vi } from 'vitest'
import { slideProbeDeck } from '../../src/kb/parsers/slide-probe-deck.js'
import { renderSlides } from '../../src/kb/parsers/slide-render.js'
import { convertWithWorker } from '../../src/kb/parsers/slide-socket.js'

const signal = new AbortController().signal
const check = () => {}
const describe = async () => '图文'

async function fixture(handler: RequestListener) {
  const dir = await mkdtemp('/tmp/echo-render-')
  const path = join(dir, 'render.sock')
  const server = createServer(handler).listen(path)
  await once(server, 'listening')
  vi.stubEnv('ECHO_SLIDE_RENDER_SOCKET', path)
  return { path, async close() {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  } }
}

afterEach(() => { vi.unstubAllEnvs() })

it('only sends checked PPTX content to the configured socket and uses the resulting PDF', async () => {
  const deck = await slideProbeDeck()
  const pdf = await readFile('test/fixtures/sample.pdf')
  const sent = vi.fn()
  const worker = await fixture(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    sent(req.method, req.url, req.headers['content-type'], req.headers['content-length'], Buffer.concat(chunks))
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length }).end(pdf)
  })
  try {
    const opts = { check, signal, describe, onSlideFailure: vi.fn() }
    const pages = await renderSlides(deck, 2, [1, 2], opts)
    expect([...pages.keys()]).toEqual([1, 2])
    expect(sent).toHaveBeenCalledWith('POST', '/convert', 'application/octet-stream', String(deck.length), deck)
    const unsafe = await JSZip.loadAsync(deck)
    unsafe.file('ppt/embeddings/book.xlsx', 'object')
    await renderSlides(await unsafe.generateAsync({ type: 'nodebuffer' }), 1, [1], opts)
    expect(opts.onSlideFailure).toHaveBeenCalledWith('unsafe_object', undefined)
    expect(sent).toHaveBeenCalledTimes(1)
  } finally { await worker.close() }
})

it.each([
  [429, 'worker_busy'], [504, 'conversion_timeout'], [413, 'pdf_limit'],
  [501, 'office_missing'], [507, 'temporary_storage'],
  [422, 'conversion_failed'], [503, 'worker_unavailable'], [200, 'worker_protocol']
] as const)('sanitizes worker status %d', async (status, code) => {
  const worker = await fixture((_req, res) => { res.writeHead(status).end('secret') })
  try {
    expect(await convertWithWorker(worker.path, await slideProbeDeck(), signal)).toBe(code)
  } finally { await worker.close() }
})

it.each([50, 33 * 1024 * 1024])('rejects a truncated or overlong reply (%i)', async length => {
  const worker = await fixture((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': length, Connection: 'close' }).end('%PDF-')
  })
  try {
    expect(await convertWithWorker(worker.path, await slideProbeDeck(), signal)).toBe(length === 50 ? 'worker_protocol' : 'pdf_limit')
  } finally { await worker.close() }
})

it('does not fall through to the native converter if the configured socket is unavailable', async () => {
  vi.stubEnv('ECHO_SLIDE_RENDER_SOCKET', '/tmp/echo-nonexistent/worker.sock')
  const onSlideFailure = vi.fn()
  await renderSlides(await slideProbeDeck(), 1, [1], { check, signal, describe, onSlideFailure })
  expect(onSlideFailure).toHaveBeenCalledWith('worker_unavailable', undefined)
})

it('propagates cancellation during socket conversion before any page is read', async () => {
  const controller = new AbortController()
  const worker = await fixture(() => { controller.abort(new Error('revoked')) })
  try {
    await expect(renderSlides(await slideProbeDeck(), 1, [1], { check, signal: controller.signal, describe })).rejects.toThrow('revoked')
  } finally { await worker.close() }
})

it('serializes a probe and a user document so a health poll cannot occupy the only slot', async () => {
  let active = 0
  let peak = 0
  const worker = await fixture((req, res) => {
    req.resume()
    peak = Math.max(peak, ++active)
    setTimeout(() => {
      active--
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': 5 }).end('%PDF-')
    }, 40)
  })
  try {
    const deck = await slideProbeDeck()
    const results = await Promise.all([convertWithWorker(worker.path, deck, signal), convertWithWorker(worker.path, deck, signal)])
    expect(results.every(Buffer.isBuffer)).toBe(true)
    expect(peak).toBe(1)
  } finally { await worker.close() }
})
