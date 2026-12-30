import type { Config } from '../config.js'
import type { DB } from '../db/index.js'
import { readWordBody } from '../documents/core/readers/docx.js'
import { renderWordPages, wordIssues, type WordIssue } from '../documents/word-render.js'
import { resolveChatConfig } from '../models/chat-config.js'
import { documentCapabilities } from '../models/document-capabilities.js'
import { createHealth } from './slide-health.js'
import { wordProbe } from './word-probe.js'

export function createParserHealth(enabled: boolean) {
  return createHealth(enabled, async () => {
    const { parts } = await readWordBody(await wordProbe(), {check: () => {}})
    return parts[0]?.text === '段落1 FIRST\n表1 行1 SECOND' ? undefined : 'invalid_package'
  }, {...wordIssues, conversion_failed:'无法读取内置样本'}, '正在验证文档解析',
  '正文、表格和隐藏内容过滤检查通过', '未开启项目群文档分析')
}

async function probe(): Promise<WordIssue | undefined> {
  let error: WordIssue | undefined
  const ink: number[] = []
  const {parts} = await renderWordPages(await wordProbe(), {
    signal:AbortSignal.timeout(35_000), check: () => {}, wordPageRender:true,
    onWordFailure(code) { error = code === 'vision_empty' ? 'raster_failed' : code },
    async describe(bytes, _mime, page) {
      const {createCanvas, loadImage} = await import('@napi-rs/canvas')
      const image = await loadImage(bytes)
      const ctx = createCanvas(320,400).getContext('2d')
      ctx.drawImage(image,0,0,320,400)
      const pixels = ctx.getImageData(0,0,320,400).data
      let dark = 0
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i] < 160 && pixels[i+3] > 200) dark++
      if (!page || dark < 10 || dark > 1600) return ''
      ink.push(page)
      return 'ok'
    }
  })
  if (error) return error
  return parts.length === 2 && ink.join() === '1,2' && parts[0].text.includes('FIRST') &&
    parts[1].text.includes('SECOND') ? undefined : 'word_mismatch'
}

export function createWordHealth(enabled: boolean, run = probe) {
  return createHealth(enabled, run, wordIssues, '正在验证 Word 分页', '两页正文、分页和页面图像检查通过',
    '未开启项目群文档分析、阅读计划或 Word 分页')
}

// Only read the current proof. Opening the operations page must never spend
// model quota or silently authorize a new probe.
export function documentVisionHealth(db: DB, cfg: Config) {
  if (!cfg.directDocumentVision) return {status:'disabled', message:'未开启文档图文直传', checkedAt:null}
  const result = documentCapabilities(db, cfg, resolveChatConfig(db, cfg))
  const {status, checkedAt, mainImages} = result
  const message = {
    verified: '默认连接已验证，单次可接收 ' + mainImages + ' 张图片',
    unsupported: '默认连接未通过图文能力验证',
    temporary: '最近一次图文验证失败，请稍后重试',
    unknown: '默认连接尚无有效的图文验证记录'
  }[status]
  return {status:status === 'verified' ? 'ready' : status === 'unknown' ? 'unknown' : 'unavailable',
    message, checkedAt:checkedAt ?? null}
}
