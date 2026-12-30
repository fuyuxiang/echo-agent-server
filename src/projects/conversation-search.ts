import { createHash } from 'node:crypto'
import type { Config } from '../config.js'
import { ProjectError } from './services.js'

export type SearchSelection = { keywords: string; revision: string }
export type PublicResult = { title: string; url: string; snippet: string }

export function searchPolicy(cfg: Config) {
  if (!cfg.projectEchoAnalysis || !cfg.projectSearchUrl) return
  const url = new URL(cfg.projectSearchUrl)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return
  return { host: url.host, revision: createHash('sha256').update(url.href).digest('hex') }
}

// The sender types the public query separately. Never infer it from chat, files, or a model.
export function validateSearch(cfg: Config, project: string, selection?: SearchSelection) {
  if (!selection || selection.revision !== searchPolicy(cfg)?.revision) {
    throw new ProjectError(409, '公开搜索服务已变更或停用，请刷新并重新核对关键词')
  }
  const terms = selection.keywords.normalize('NFKC').toLowerCase()
  const name = project.trim().normalize('NFKC').toLowerCase()
  if (!/^[\p{L}\p{N} .+#-]{1,100}$/u.test(terms) || !/\p{L}/u.test(terms)
    || /\d{5}|[\da-z_-]{32}|客户|内部|保密|密码|密钥|secret|token|password|api[- ]?key/i.test(terms)
    || (name && terms.replaceAll(' ', '').includes(name.replaceAll(' ', '')))) {
    throw new ProjectError(400, '请只填写可公开的产品名和关键词，移除项目名、内部编号或敏感信息')
  }
}

function parseResult(row: unknown): PublicResult[] {
  if (!row || typeof row !== 'object') return []
  const {title, url, snippet} = row as Record<string, unknown>
  if (typeof url !== 'string' || typeof title !== 'string' || typeof snippet !== 'string' || url.length > 512) return []
  try {
    const target = new URL(url)
    if (target.protocol !== 'https:' || target.username || target.password) return []
    return [{ title:title.replace(/\s+/g, ' ').slice(0, 100), url:target.href, snippet:snippet.slice(0, 800) }]
  } catch { return [] }
}

export async function searchPublic(cfg: Config, selection: SearchSelection, signal: AbortSignal) {
  if (selection.revision !== searchPolicy(cfg)?.revision || !cfg.projectSearchUrl) return []
  const response = await fetch(cfg.projectSearchUrl, {
    method:'POST', redirect:'error', signal:AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    headers:{'content-type':'application/json', ...(cfg.projectSearchKey && {authorization:'Bearer ' + cfg.projectSearchKey})},
    body:JSON.stringify({ query:selection.keywords })
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('搜索服务不可用')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > 256 * 1024) throw new Error('搜索结果过大')
    chunks.push(chunk)
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!Array.isArray(payload.results)) throw new Error('搜索结果格式错误')
  return (payload.results as unknown[]).slice(0, 10).flatMap(parseResult).slice(0, 5)
}
