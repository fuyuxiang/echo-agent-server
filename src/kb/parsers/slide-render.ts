import { spawn } from 'node:child_process'
import { mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { elements, openOffice, type VisualOptions } from './office.js'


// Only accept scanned OOXML with a normal presentation entry point. Even a
// harmless external hyperlink disables conversion. Structural parsing remains.
async function safeForOffice(data: Buffer) {
  const pack = await openOffice(data)
  const types = await pack.xml('[Content_Types].xml')
  if (!types || !elements(types, 'Override').some(e => e.getAttribute('PartName') === '/ppt/presentation.xml' &&
    e.getAttribute('ContentType') === 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml')) return false
  for (const name of pack.names) {
    if (/^ppt\/printerSettings\/printerSettings\d+\.bin$/i.test(name)) continue
    if (/(?:\.bin$|macrosheets?|activeX|customUI|embeddings?|oleObject)/i.test(name)) return false
    if (/^ppt\/slides\/[^/]+\.xml$/i.test(name)) {
      const root = await pack.xml(name)
      if (!root || elements(root, 'cNvPr').some(e => /^(1|true|on)$/i.test(e.getAttribute('hidden') ?? ''))) return false
    }
    if (!/\.rels$/i.test(name)) continue
    const links = await pack.xml(name)
    if (!links || elements(links, 'Relationship').some(link =>
      /^external$/i.test(link.getAttribute('TargetMode')?.trim() ?? '') ||
      /[:\\]|^\/\//.test(link.getAttribute('Target') ?? '') ||
      /vbaProject|oleObject|activeX/i.test(link.getAttribute('Type') ?? ''))) return false
  }
  return true
}

async function convert(dir: string, signal: AbortSignal) {
  const mac = process.platform === 'darwin'
  if (!mac && process.platform !== 'linux') throw new Error('unsupported sandbox')
  const work = mac ? dir : '/work'
  const env = { PATH: '/usr/bin:/bin', HOME: work, TMPDIR: work, LANG: 'C.UTF-8', SAL_USE_VCLPLUGIN: 'svp' }
  if (mac) {
    await writeFile(join(dir, 'fonts.conf'),
      '<fontconfig><dir>/System/Library/Fonts</dir><dir>/Library/Fonts</dir><cachedir prefix="xdg">fontconfig</cachedir></fontconfig>')
    Object.assign(env, { FONTCONFIG_FILE: join(dir, 'fonts.conf') })
  }
  const sandbox = mac ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap'
  const office = mac ? await realpath(process.env.ECHO_SOFFICE_PATH ?? '/Applications/LibreOffice.app/Contents/MacOS/soffice')
    : '/usr/lib/libreoffice/program/soffice.bin'
  const args = mac ? ['-D', 'work=' + dir, '-D', 'app=' + resolve(office, '../../..'), '-p', [
    '(version 1)(deny default)(allow process-exec process-fork sysctl-read mach-lookup file-read-metadata)',
    '(allow file-read* (literal "/") (subpath (param "app")) (subpath "/System") (subpath "/usr") (subpath "/Library/Fonts") (subpath "/dev") (subpath "/private/etc"))',
    '(allow file-read* file-write* (subpath (param "work")) (literal "/dev/null"))'
  ].join('')] : ['--unshare-all', '--die-with-parent', '--new-session', '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--ro-bind', '/etc/fonts', '/etc/fonts',
    '--ro-bind-try', '/etc/libreoffice', '/etc/libreoffice', '--dev', '/dev', '--proc', '/proc',
    '--tmpfs', '/tmp', '--bind', dir, work, '--chdir', work, '--']
  args.push(office, '-env:UserInstallation=' + pathToFileURL(work + '/profile').href, '--headless', '--norestore',
    '--nodefault', '--nofirststartwizard', '--convert-to',
    'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"false"},"ExportNotesPages":{"type":"boolean","value":"false"}}',
    '--outdir', work, work + '/deck.pptx')
  signal.throwIfAborted()
  await new Promise<void>((done, fail) => {
    const child = spawn(sandbox, args, { cwd: dir, stdio: 'ignore', env, detached: true })
    const kill = () => { if (child.pid) try { process.kill(-child.pid, 'SIGKILL') } catch { /* exited */ } }
    signal.addEventListener('abort', kill, { once: true })
    const timer = setTimeout(kill, 25_000)
    child.on('error', fail)
    child.once('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', kill)
      if (code === 0) done()
      else fail(new Error('conversion failed ' + code))
    })
  })
}

async function convertPdf(data: Buffer, options: VisualOptions, run: typeof convert) {
  if (!await safeForOffice(data).catch(() => false)) return
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'echo-slides-')))
  try {
    await writeFile(join(dir, 'deck.pptx'), data, { mode: 0o600 })
    options.check()
    options.signal.throwIfAborted()
    try { await run(dir, options.signal) } catch { return }
    const file = await open(join(dir, 'deck.pdf'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
    if (!file) return
    try {
      const stat = await file.stat()
      if (stat.isFile() && stat.size <= 32 * 1024 * 1024) return await file.readFile()
    } finally { await file.close() }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

export async function renderSlides(data: Buffer, count: number, selected: number[], options: VisualOptions, run = convert) {
  const captions = new Map<number, string>()
  if (!selected.length) return captions
  const check = () => { options.signal.throwIfAborted(); options.check() }
  check()
  const pdf = await convertPdf(data, options, run)
  check()
  if (!pdf) return captions
  const { PDFParse } = await import('pdf-parse')
  const parser = new PDFParse({ data: new Uint8Array(pdf), isEvalSupported: false, useWorkerFetch: false, maxImageSize: 16_000_000 })
  let release: Promise<void> | undefined
  const cancel = () => { release = parser.destroy().catch(() => {}) }
  options.signal.addEventListener('abort', cancel, { once: true })
  try {
    check()
    const info = await parser.getInfo({ parsePageInfo: true }).catch(() => undefined)
    check()
    if (!info || info.total !== count) return captions
    for (const page of selected) {
      const size = info.pages[page - 1]
      if (!size || !(size.width > 0 && size.height > 0)) continue
      const scale = 1600 / Math.max(size.width, size.height)
      const image = await parser.getScreenshot({ partial: [page], scale, imageBuffer: true, imageDataUrl: false }).catch(() => undefined)
      check()
      const bytes = image?.pages[0]?.data
      if (!bytes?.length || bytes.length > 5 * 1024 * 1024) continue
      const read = () => options.describe(Buffer.from(bytes), 'image/png')
      const text = await (options.pageRead ? options.pageRead(page, 'slide', read) : read())
      check()
      if (text.trim()) captions.set(page, text.trim())
    }
    return captions
  } finally {
    options.signal.removeEventListener('abort', cancel)
    await (release ?? parser.destroy())
  }
}
