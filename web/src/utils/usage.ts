export const workspacePeriods = [
  { value: '7', label: '近 7 天' },
  { value: '30', label: '近 30 天' },
  { value: 'month', label: '本月' },
]

export function workspacePeriod(search: URLSearchParams) {
  return workspacePeriods.find(p => p.value === search.get('period'))?.value ?? '30'
}

export function usageFrom(period: string, now = Date.now()) {
  if (period !== 'month') return now - Number(period) * 86400000
  // 与账本按北京时间分日的口径一致，不受浏览器时区影响。
  const month = new Date(now + 8 * 3600000).toISOString().slice(0, 7)
  return Date.parse(`${month}-01T00:00:00+08:00`)
}

export function actualTokens(data: { summary: { calls: number; totalTokens: number }; coverage?: { known: number } }) {
  return data.summary.calls && data.coverage?.known === 0 ? null : data.summary.totalTokens
}
