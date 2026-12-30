// Only the dedicated, networkless converter container runs LibreOffice directly.
// It shares just this socket with the API, never a document directory.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const socket = '/run/echo-slides/render.sock'
const maxInput = 5 * 1024 * 1024
const maxOutput = 32 * 1024 * 1024

async function convert(input, word, signal, { office = '/usr/bin/soffice', tmp = '/tmp', timeoutMs = 25_000 }) {
  const source = word ? 'body.docx' : 'deck.pptx'
  const dir = await mkdtemp(join(await realpath(tmp), 'slides-'))
  try {
    await writeFile(join(dir, source), input, { mode: 0o600 })
    signal.throwIfAborted()
    const child = spawn(office, [
      '-env:UserInstallation=' + pathToFileURL(join(dir, 'profile')).href,
      '--headless', '--norestore', '--nodefault', '--nofirststartwizard', '--convert-to',
      word ? 'pdf:writer_pdf_Export:{"ExportNotes":{"type":"boolean","value":"false"},"ExportNotesInMargin":{"type":"boolean","value":"false"}}'
        : 'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"false"},"ExportNotesPages":{"type":"boolean","value":"false"}}',
      '--outdir', dir, join(dir, source)
    ], {
      cwd: dir, detached: true, stdio: 'ignore',
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', SAL_USE_VCLPLUGIN: 'svp', HOME: dir, TMPDIR: dir }
    })
    const kill = () => {
      // Kill the launcher and all its children, even if only soffice.bin is still busy.
      if (child.pid) try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
    }
    signal.addEventListener('abort', kill, { once: true })
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; kill() }, timeoutMs)
    try {
      const [code] = await once(child, 'close')
      if (timedOut) return 504
      if (code !== 0) return 422
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'EACCES') return 501
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', kill)
    }
    signal.throwIfAborted()
    const file = await open(join(dir, word ? 'body.pdf' : 'deck.pdf'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
    if (!file) return 422
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size < 5) return 422
      if (stat.size > maxOutput) return 413
      const pdf = await file.readFile()
      return pdf.subarray(0, 5).toString() === '%PDF-' ? pdf : 422
    } finally { await file.close() }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

export function createSlideServer(options = {}) {
  let busy = false
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, connectionsCheckingInterval: 1000 }, async (req, res) => {
    res.setHeader('Connection', 'close')
    const reject = code => res.writeHead(code, { 'Content-Length': 0 }).end()
    const word = req.url === '/convert/word'
    if (req.method !== 'POST' || (!word && req.url !== '/convert')) return reject(404)
    if (req.headers['content-type'] !== 'application/octet-stream') return reject(415)
    const length = Number(req.headers['content-length'])
    if (!Number.isInteger(length) || length < 1) return reject(400)
    if (length > maxInput) return reject(413)
    if (busy) return reject(429)
    busy = true
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const result = await convert(Buffer.concat(chunks, length), word, controller.signal, options)
      if (typeof result === 'number') return reject(result)
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': result.length }).end(result)
    } catch (error) {
      const storage = ['ENOENT', 'EACCES', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(error.code)
      if (!res.destroyed) reject(storage ? 507 : 503)
    } finally { busy = false }
  })
  server.maxRequestsPerSocket = 1
  server.maxConnections = 12
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077)
  await rm(socket, { force: true })
  createSlideServer().listen(socket)
}
