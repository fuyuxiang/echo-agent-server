import { extname } from 'node:path'
import { z } from 'zod'
import type { Config } from '../config.js'
import { CHAT_OFFICE_LIMIT, scanDocument } from '../security/content-scanner.js'
import { ProjectError } from './services.js'

const types: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}

export const chatFileInput = z.object({
  name: z.string().trim().min(1).max(255).regex(/^[^/\\:\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+$/),
  mime: z.string().max(128),
  base64: z.string().min(1)
}).strict()

export async function scanChatFiles(files: z.infer<typeof chatFileInput>[], cfg: Config) {
  let remaining = 5 * 1024 * 1024
  const uploads = files.map(({ name, mime, base64 }) => {
    const extension = extname(name).toLowerCase()
    if (types[extension] !== mime) throw new ProjectError(415, '群文件类型不支持或与文件名不符')
    const data = Buffer.from(base64, 'base64')
    if (!data.length || data.toString('base64') !== base64) throw new ProjectError(400, '群文件内容无效')
    remaining -= data.length
    if (remaining < 0) throw new ProjectError(413, '每条消息的群文件合计不能超过 5 MiB')
    return { name, mime, data }
  })
  for (const { name, mime, data } of uploads) {
    const type = mime.startsWith('image/') ? 'image' : mime === 'text/csv' ? 'txt' : extname(name).slice(1).toLowerCase()
    const result = await scanDocument(data, type, cfg, 'chat')
    if (result.findings.some(finding => finding.code === 'OFFICE_SCAN_LIMIT')) {
      throw new ProjectError(413, `群 Office 文件解压后最多 ${CHAT_OFFICE_LIMIT.bytes / 1024 / 1024} MiB、${CHAT_OFFICE_LIMIT.parts} 项，请拆分文件再发送`)
    }
    if (result.status !== 'passed' || (type === 'image' && result.detectedMime !== mime)) {
      throw new ProjectError(422, '群文件内容与类型不符或未通过安全扫描')
    }
  }
  return uploads
}
