import type { AccessContext } from '../auth/scopes.js'
import type { DB } from '../db/index.js'

const dayMs = 86_400_000
const shanghaiOffset = 8 * 3_600_000
const windowDays = 30

/** Match the usage charts' Shanghai calendar, including today up to the refresh time. */
export function knowledgeSummary(db: DB, shared: AccessContext, now: number) {
  const firstDay = Math.floor((now + shanghaiOffset) / dayMs) - windowDays + 1
  const since = firstDay * dayMs - shanghaiOffset
  const trend = Array.from({ length: windowDays }, (_, i) => ({
    day: new Date((firstDay + i) * dayMs).toISOString().slice(0, 10),
    total: 0,
    answered: 0,
  }))
  const rows = db.prepare(`
    SELECT CAST((created_at - @since) / @dayMs AS INTEGER) AS dayIndex,
           COUNT(*) AS total, SUM(answered = 1) AS answered,
           COUNT(feedback) AS feedback,
           COUNT(*) FILTER (WHERE feedback IN ('not_helpful', 'wrong')) AS negative
      FROM qa_events
     WHERE created_at BETWEEN @since AND @now
     GROUP BY dayIndex
  `).all({ since, dayMs, now }) as {
    dayIndex: number; total: number; answered: number; feedback: number; negative: number
  }[]
  const totals = { total: 0, answered: 0, feedback: 0, negative: 0 }
  for (const row of rows) {
    trend[row.dayIndex].total = row.total
    trend[row.dayIndex].answered = row.answered
    totals.total += row.total
    totals.answered += row.answered
    totals.feedback += row.feedback
    totals.negative += row.negative
  }

  const scopes = shared.scopeIds.map(() => '?').join(',') || "''"
  const cited = db.prepare(`
    SELECT COUNT(DISTINCT q.id) AS answers, COUNT(DISTINCT COALESCE(d.family_id, d.id)) AS documents
      FROM qa_events q, json_each(q.cited_chunks) cited
      JOIN chunks ch ON ch.id = cited.value
      JOIN documents d ON d.id = ch.doc_id
     WHERE q.created_at BETWEEN ? AND ? AND d.scope_id IN (${scopes}) AND d.sensitivity <= ?
  `).get(since, now, ...shared.scopeIds, shared.clearance)
  return { windowDays, ...totals, cited, trend }
}
