import { spawn } from 'node:child_process'
import { access, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { elements, openOffice, type VisualOptions } from './office.js'
import { convertWithWorker } from './slide-socket.js'
import type { SlideIssue } from './slide-issues.js'
import { EmptyCaptionError } from '../services/vlm.js'

type SlideOptions = VisualOptions & { onSlideFailure?: (code: SlideIssue, page?: number) => void }
type Convert = (dir: string, signal: AbortSignal) => Promise<void | SlideIssue>

// Only accept scanned OOXML with a normal presentation entry point. Even a
// harmless external hyperlink disables conversion. Structural parsing remains.
async function blockedReason(data: Buffer): Promise<SlideIssue | undefined> {
  const pack = await openOffice(data)
  const types = await pack.xml('[Content_Types].xml')
  if (!types || !elements(types, 'Override').some(e => e.getAttribute('PartName') === '/ppt/presentation.xml' &&
    e.getAttribute('ContentType') === 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml')) return 'invalid_package'
  for (const name of pack.names) {
    if (/^ppt\/printerSettings\/printerSettings\d+\.bin$/i.test(name)) continue
    if (/(?:\.bin$|macrosheets?|activeX|customUI|embeddings?|oleObject)/i.test(name)) return 'unsafe_object'
    if (/^ppt\/slides\/[^/]+\.xml$/i.test(name)) {
      const root = await pack.xml(name)
      if (!root) return 'invalid_package'
      if (elements(root, 'cNvPr').some(e => /^(1|true|on)$/i.test(e.getAttribute('hidden') ?? ''))) return 'hidden_shape'
    }
    if (!/\.rels$/i.test(name)) continue
    const links = await pack.xml(name)
    if (!links) return 'invalid_package'
    if (elements(links, 'Relationship').some(link =>
      /^external$/i.test(link.getAttribute('TargetMode')?.trim() ?? '') ||
      /[:\\]|^\/\//.test(link.getAttribute('Target') ?? '') ||
      /vbaProject|oleObject|activeX/i.test(link.getAttribute('Type') ?? ''))) return 'unsafe_link'
  }
}

const convert: Convert = async (dir, signal) => {
  const mac = process.platform === 'darwin'
  if (!mac && process.platform !== 'linux') return 'unsupported_platform'
  const work = mac ? dir : '/work'
  const env = { PATH: '/usr/bin:/bin', HOME: work, TMPDIR: work, LANG: 'C.UTF-8', SAL_USE_VCLPLUGIN: 'svp' }
  if (mac) {
    await writeFile(join(dir, 'fonts.conf'),
      '<fontconfig><dir>/System/Library/Fonts</dir><dir>/Library/Fonts</dir><cachedir prefix="xdg">fontconfig</cachedir></fontconfig>')
    Object.assign(env, { FONTCONFIG_FILE: join(dir, 'fonts.conf') })
  }
  const sandbox = mac ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap'
  const office = mac ? await realpath(process.env.ECHO_SOFFICE_PATH ?? '/Applications/LibreOffice.app/Contents/MacOS/soffice').catch(() => '')
    : '/usr/lib/libreoffice/program/soffice'
  const executable = (path: string) => access(path, constants.X_OK).then(() => true, () => false)
  if (!office || !await executable(office)) return 'office_missing'
  if (!await executable(sandbox)) return 'sandbox_missing'
  const args = mac ? ['-D', 'work=' + dir, '-D', 'app=' + resolve(office, '../../..'), '-p', [
    '(version 1)(deny default)(allow process-exec process-fork sysctl-read mach-lookup file-read-metadata)',
    '(allow file-read* (literal "/") (subpath (param "app")) (subpath "/System") (subpath "/usr") (subpath "/Library/Fonts") (subpath "/dev") (subpath "/private/etc"))',
    '(allow file-read* file-write* (subpath (param "work")) (literal "/dev/null"))'
  ].join('')] : ['--unshare-all', '--die-with-parent', '--new-session', '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--ro-bind', '/etc/fonts', '/etc/fonts',
    '--ro-bind-try', '/etc/libreoffice', '/etc/libreoffice', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--bind', dir, work, '--chdir', work, '--']
  args.push(office, '-env:UserInstallation=' + pathToFileURL(work + '/profile').href, '--headless', '--norestore',
    '--nodefault', '--nofirststartwizard', '--convert-to',
    'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"false"},"ExportNotesPages":{"type":"boolean","value":"false"}}',
    '--outdir', work, work + '/deck.pptx')
  signal.throwIfAborted()
  return new Promise<void | SlideIssue>((done) => {
    const child = spawn(sandbox, args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], env, detached: true })
    const kill = () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL') } catch { /* exited */ } }
    let reason: SlideIssue = 'conversion_failed'
    child.stderr.on('data', chunk => {
      if (reason !== 'conversion_timeout' && /bwrap:|sandbox-exec:|operation not permitted/i.test(String(chunk))) {
        reason = 'sandbox_denied'
      }
    })
    signal.addEventListener('abort', kill, { once: true })
    const timer = setTimeout(() => { reason = 'conversion_timeout'; kill() }, 25_000)
    child.once('error', () => { reason = 'sandbox_denied' })
    child.once('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', kill)
      done(code === 0 ? undefined : reason)
    })
  })
}

async function convertPdf(data: Buffer, options: SlideOptions, run: Convert): Promise<Buffer | SlideIssue> {
  const dir = await mkdtemp(join(tmpdir(), 'echo-slides-')).then(path => realpath(path)).catch(() => undefined)
  if (!dir) return 'temporary_storage'
  try {
    try { await writeFile(join(dir, 'deck.pptx'), data, { mode: 0o600 }) }
    catch { return 'temporary_storage' }
    options.signal.throwIfAborted()
    options.check()
    const failure = await run(dir, options.signal).catch(() => 'conversion_failed' as const)
    if (failure) return failure
    const file = await open(join(dir, 'deck.pdf'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
    if (!file) return 'missing_pdf'
    try {
      const stat = await file.stat()
      if (!stat.isFile() || !stat.size) return 'missing_pdf'
      if (stat.size > 32 * 1024 * 1024) return 'pdf_limit'
      return await file.readFile()
    } catch { return 'missing_pdf' } finally { await file.close() }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

function visionIssue(error: unknown): SlideIssue {
  if (error instanceof EmptyCaptionError) return 'vision_empty'
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return 'vision_timeout'
    if ('code' in error && error.code === 'quota_exceeded') return 'vision_quota'
    if (error.message.includes('未配置')) return 'vision_disabled'
    if (error.message.includes('数量已达上限')) return 'image_budget'
  }
  return 'vision_failed'
}

async function openPdf(pdf: Buffer) {
  const { PDFParse } = await import('pdf-parse')
  return new PDFParse({ data: new Uint8Array(pdf), isEvalSupported: false, useWorkerFetch: false, maxImageSize: 16_000_000 })
}

export async function renderSlides(data: Buffer, count: number, selected: number[], options: SlideOptions, run: Convert = convert) {
  const captions = new Map<number, string>()
  if (!selected.length) return captions
  const check = () => { options.signal.throwIfAborted(); options.check() }
  const failed = (reason: SlideIssue, page?: number) => {
    options.onSlideFailure?.(reason, page)
    return captions
  }
  check()
  const blocked = await blockedReason(data).catch(() => 'invalid_package' as const)
  check()
  if (blocked) return failed(blocked)
  const socket = process.env.ECHO_SLIDE_RENDER_SOCKET
  const pdf = socket && run === convert
    ? await convertWithWorker(socket, data, options.signal)
    : await convertPdf(data, options, run)
  check()
  if (typeof pdf === 'string') return failed(pdf)
  const parser = await openPdf(pdf).catch(() => undefined)
  if (!parser) return failed('pdf_invalid')
  let release: Promise<void> | undefined
  const cancel = () => { release = parser.destroy().catch(() => {}) }
  options.signal.addEventListener('abort', cancel, { once: true })
  try {
    check()
    const info = await parser.getInfo({ parsePageInfo: true }).catch(() => undefined)
    check()
    if (!info) return failed('pdf_invalid')
    if (info.total !== count) return failed('page_count_mismatch')
    for (const page of selected) {
      const size = info.pages[page - 1]
      if (!size || !(size.width > 0 && size.height > 0)) {
        failed('raster_failed', page)
        continue
      }
      const scale = 1600 / Math.max(size.width, size.height)
      const image = await parser.getScreenshot({ partial: [page], scale, imageBuffer: true, imageDataUrl: false }).catch(() => undefined)
      check()
      const bytes = image?.pages[0]?.data
      if (!bytes?.length || bytes.length > 5 * 1024 * 1024) {
        failed(bytes?.length ? 'image_limit' : 'raster_failed', page)
        continue
      }
      const png = Buffer.from(bytes)
      if (await options.capture?.(png, 'image/png', page, 'pageImage')) {
        check()
        captions.set(page, '')
        continue
      }
      check()
      let issue: SlideIssue = 'vision_empty'
      const read = async () => {
        try {
          return await (options.documentMode ? options.describe(png, 'image/png', page, 'pageImage') : options.describe(png, 'image/png'))
        }
        catch (error) { issue = visionIssue(error); return '' }
      }
      const text = await (options.pageRead ? options.pageRead(page, 'slide', read) : read())
      check()
      if (text.trim()) captions.set(page, text.trim())
      else failed(issue, page)
    }
    return captions
  } finally {
    options.signal.removeEventListener('abort', cancel)
    await (release ?? parser.destroy().catch(() => {}))
  }
}
