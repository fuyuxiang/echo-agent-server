import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { request, type ClientRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSlideServer } from '../deploy/slide-renderer/worker.mjs'

describe.skipIf(process.platform === 'win32')('PPTX conversion socket', () => {
  let root: string, jobs: string, socketPath: string
  let settings: { office: string; tmp: string; timeoutMs: number }
  let server: ReturnType<typeof createSlideServer>
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'slides-'))
    jobs = join(root, 'jobs')
    await mkdir(jobs)
    socketPath = join(root, 'worker.sock')
    const office = join(root, 'office')
    await writeFile(office, `#!/bin/sh
set -eu
test "$HOME" = "$PWD" && test "$TMPDIR" = "$PWD"
test "$1" = "-env:UserInstallation=file://$PWD/profile"
if [ -f body.docx ]; then
  test ! -f deck.pptx
  test "$(cat body.docx)" = "sanitized"
  case "$*" in
    *"writer_pdf_Export"*"ExportNotes"*"false"*) printf '%%PDF-1.7 writer' > body.pdf ;;
    *) exit 1 ;;
  esac
  exit
fi
case "$(cat deck.pptx)" in
  hang) echo $$ > ../../started; exec sleep 30 ;;
  fail) exit 1 ;;
  symlink) ln -s deck.pptx deck.pdf ;;
  large) dd if=/dev/zero of=deck.pdf bs=1 count=1 seek=33554432 ;;
  invalid) printf 'not a PDF' > deck.pdf ;;
  *) printf '%%PDF-1.7 mock' > deck.pdf ;;
esac
`, { mode: 0o700 })
    settings = { office, tmp: jobs, timeoutMs: 8_000 }
    server = createSlideServer(settings)
    server.listen(socketPath)
    await once(server, 'listening')
  })
  afterEach(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })

  function convert(body: string, overrides: Record<string, string> = {}, path = '/convert') {
    let req: ClientRequest
    const result = new Promise<{ status: number; mime?: string; length?: string; body: string }>((resolve, reject) => {
      req = request({ socketPath, method: 'POST', path, agent: false,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length), ...overrides }
      }, res => {
        let text = ''
        res.on('data', chunk => { text += chunk })
        res.once('end', () => resolve({ status: res.statusCode!, mime: res.headers['content-type'], length: res.headers['content-length'], body: text }))
      })
      req.on('error', reject)
      req.end(body)
    })
    return { result, cancel: () => req.destroy() }
  }

  it('accepts only the fixed endpoint and bounded binary requests', async () => {
    expect((await convert('x', {}, '/other').result).status).toBe(404)
    expect((await convert('', {}).result).status).toBe(400)
    expect((await convert('x', { 'Content-Type': 'text/plain' }).result).status).toBe(415)
    expect((await convert('x', { 'Content-Length': '5242881' }).result).status).toBe(413)
    expect(await readdir(jobs)).toEqual([])
  })

  it('isolates Writer on a separate fixed endpoint and keeps Impress unchanged', async () => {
    expect(await convert('sanitized', {}, '/convert/word').result).toMatchObject({ status: 200, body: '%PDF-1.7 writer' })
    expect(await convert('sanitized').result).toMatchObject({ status: 200, body: '%PDF-1.7 mock' })
    expect(await readdir(jobs)).toEqual([])
  })

  it('sends only a bounded regular PDF and removes the isolated workspace on every exit', async () => {
    const body = '%PDF-1.7 mock'
    expect(await convert('valid').result).toEqual({ status: 200, mime: 'application/pdf', length: String(body.length), body })
    for (const [data, status] of [['fail', 422], ['symlink', 422], ['invalid', 422], ['large', 413]] as const) {
      expect(await convert(data).result).toMatchObject({ status, body: '' })
      expect(await readdir(jobs)).toEqual([])
    }
  })

  it('distinguishes missing Impress from unavailable temporary storage without returning paths', async () => {
    settings.office = join(root, 'missing')
    expect(await convert('valid').result).toMatchObject({ status: 501, body: '' })
    expect(await readdir(jobs)).toEqual([])
    settings.tmp = join(root, 'missing')
    expect(await convert('valid').result).toMatchObject({ status: 507, body: '' })
  })

  it('rejects concurrent jobs and terminates the process on disconnect or timeout', async () => {
    const first = convert('hang')
    await vi.waitFor(() => access(join(root, 'started')), { timeout: 3000 })
    const pid = Number(await readFile(join(root, 'started'), 'utf8'))
    expect((await convert('valid').result).status).toBe(429)
    first.cancel()
    await expect(first.result).rejects.toThrow()
    await vi.waitFor(async () => expect(await readdir(jobs)).toEqual([]))
    expect(() => process.kill(pid, 0)).toThrow()
    settings.timeoutMs = 250
    expect(await convert('hang').result).toMatchObject({ status: 504, body: '' })
    settings.timeoutMs = 8_000
    expect(await readdir(jobs)).toEqual([])
    expect((await convert('valid').result).status).toBe(200)
  })
})
