import { promotedDocument } from './chat-promotion.js'
import { z } from 'zod'
import { projectAudienceClearance } from './conversation-settings.js'
import type { ProjectServices } from './services.js'

const listQuery = z.object({
  cursor: z.string().regex(/^[1-9]\d{0,15}:[0-9]$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  q: z.string().trim().max(255).default(''),
  memberId: z.string().uuid().optional(),
  type: z.enum(['image', 'document']).optional()
}).strict()

type ChatRow = {
  id: string; name: string; mime: string; size: number; position: number
  messageId: string; revision: number; sequence: number; createdAt: number
  authorId: string; authorName: string; guards: string; messageGuards: string; withdrawnAt: number | null
}

export function registerChatLibrary(s: ProjectServices) {
  s.route('GET', '/api/v1/projects/:projectId/chat-files', req => {
    const user = s.actor(req)
    const p = s.project(s.pid(req), user)
    const { cursor, limit, q, memberId, type } = listQuery.parse(req.query)
    const [sequence, position] = cursor ? cursor.split(':').map(Number) : [Infinity, 0]
    const audience = projectAudienceClearance(s.db, p.id)
    // Stream metadata only. A hidden source must affect neither the count nor the page boundary.
    const rows = s.db.prepare(`SELECT f.id,f.name,f.mime,length(f.data) AS size,f.position,
      m.id AS messageId,m.revision,m.sequence,m.created_at AS createdAt,m.author_id AS authorId,m.author_name AS authorName,
      m.document_guards_json AS guards,m.message_guards_json AS messageGuards,m.withdrawn_at AS withdrawnAt
      FROM project_chat_messages m JOIN project_chat_files f ON f.message_id=m.id
      WHERE m.project_id=@project AND m.author_kind='human' AND m.withdrawn_at IS NULL
       AND (@member IS NULL OR m.author_id=@member)
       AND (@image IS NULL OR (f.mime LIKE 'image/%')=@image)
       AND (instr(lower(f.name),lower(@q)) OR instr(lower(m.author_name),lower(@q)))
      ORDER BY m.sequence DESC,f.position`).iterate({
        project: p.id, member: memberId ?? null, image: type ? Number(type === 'image') : null, q
      }) as Iterable<ChatRow>
    let total = 0, nextCursor: string | undefined, last: string | undefined
    const items = []
    for (const { guards, messageGuards, withdrawnAt, position: index, ...file } of rows) {
      if (!s.conversation.messageVisible(p, audience, { guards, messageGuards, withdrawnAt })) continue
      total++
      if (file.sequence > sequence || file.sequence === sequence && index <= position) continue
      if (items.length === limit) { nextCursor = last; continue }
      const promoted = promotedDocument(s, p, file.id, user)
      const canPromote = s.app.deps.cfg.projectChatFilePromotion && file.authorId === user && p.role !== 'viewer' && (promoted === undefined || !!promoted?.removed)
      items.push({ ...file, canPromote, promoted: promoted ?? undefined })
      last = file.sequence + ':' + index
    }
    return { items, total, nextCursor }
  })
}
