import { Card, Collapse, Empty, Table } from 'antd'
import { useEffect, useId, useRef, useState } from 'react'
import type { UsageDay } from '../api/operations'
import { fmtTokenCount } from '../utils/format'
import { renderTokenCount } from './UsageSummary'

const known = (row: UsageDay) => row.knownCalls !== 0 || row.calls === 0
const number = (n: number) => n.toLocaleString('zh-CN')

export default function UsageTrend({ items, showDailyData = true }: { items: UsageDay[]; showDailyData?: boolean }) {
  const id = useId()
  const chart = useRef<SVGSVGElement>(null)
  const [width, setWidth] = useState(800)
  const empty = !items.length || items.every(row => row.knownCalls === 0)
  useEffect(() => {
    if (!chart.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) setWidth(entry.contentRect.width)
    })
    observer.observe(chart.current)
    return () => observer.disconnect()
  }, [empty])

  if (empty) return (
    <Card title="Token 使用趋势">
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={items.length ? '当前调用的用量尚待核对，暂不绘制实际 Token 趋势' : '当前时间范围内暂无调用记录'} />
    </Card>
  )

  const first = Date.parse(items[0].day + 'T00:00:00+08:00')
  const last = Date.parse(items[items.length - 1].day + 'T00:00:00+08:00')
  const byDay = new Map(items.map(row => [row.day, row]))
  const rows: UsageDay[] = []
  for (let day = first; day <= last; day += 86400000) {
    const key = new Date(day + 28800000).toISOString().slice(0, 10)
    rows.push(byDay.get(key) ?? { day: key, totalTokens: 0, calls: 0, knownCalls: 0 })
  }
  // 无调用的日期补零，只有未知用量的日期断开折线。
  const segments: number[][] = []
  rows.forEach((row, i) => {
    if (!known(row)) return
    if (i === 0 || !known(rows[i - 1])) segments.push([])
    segments[segments.length - 1].push(i)
  })

  const peak = Math.max(...rows.map(row => row.totalTokens))
  const valueTicks = [...new Set([0, Math.round(peak / 2), peak])].map(value => ({ value, label: fmtTokenCount(value) }))
  const left = Math.max(36, ...valueTicks.map(({ label }) => label.length * 8 + 10))
  const right = width - 8
  const x = (i: number) => rows.length === 1 ? (left + right) / 2 : left + i * (right - left) / (rows.length - 1)
  const y = (value: number) => 146 - value / Math.max(1, peak) * 132
  const ticks = Math.min(rows.length - 1, Math.max(1, Math.floor((right - left) / 115)))

  return (
    <Card title="Token 使用趋势" extra={<span className="echo-muted">单日峰值 {renderTokenCount(peak)} Token</span>}>
      <svg ref={chart} className="echo-line-chart" viewBox={`0 0 ${width} 180`} role="img" aria-labelledby={id}>
        <title id={id}>
          从 {rows[0].day} 到 {rows[rows.length - 1].day} 的每日 Token 用量
          {showDailyData && '，详细数值可展开数据表'}
        </title>
        {valueTicks.map(({ value, label }) => (
          <g key={value}>
            <line x1={left} x2={right} y1={y(value)} y2={y(value)} stroke="var(--echo-border)" />
            <text x={left - 10} y={y(value) + 4} textAnchor="end">
              {label}
              <title>{number(value)} Token</title>
            </text>
          </g>
        ))}
        {segments.map(segment => (
          <polyline key={segment[0]} points={segment.map(i => `${x(i)},${y(rows[i].totalTokens)}`).join(' ')} fill="none" stroke="var(--echo-brand)" strokeWidth="2.5" />
        ))}
        {rows.map((row, i) => known(row) && (
          <circle key={row.day} cx={x(i)} cy={y(row.totalTokens)} r={rows.length < 40 ? 3 : 2} fill="var(--echo-brand)">
            <title>{row.day}，{number(row.totalTokens)} Token，{number(row.calls)} 次调用</title>
          </circle>
        ))}
        {Array.from({ length: ticks + 1 }, (_, tick) => {
          const i = ticks ? Math.round(tick * (rows.length - 1) / ticks) : 0
          const anchor = !ticks ? 'middle' : tick === 0 ? 'start' : tick === ticks ? 'end' : 'middle'
          return <text key={i} x={x(i)} y="170" textAnchor={anchor}>{rows[i].day}</text>
        })}
      </svg>
      {showDailyData && <Collapse size="small" items={[{
        key: 'data', label: '查看每日数据',
        children: <Table rowKey="day" dataSource={rows} pagination={{ pageSize: 15 }} columns={[
          { title: '日期', dataIndex: 'day' },
          { title: '实际 Token', dataIndex: 'totalTokens', render: (n, row) => known(row) ? number(n) : '待核对' },
          { title: '调用次数', dataIndex: 'calls' },
        ]} />,
      }]} />}
    </Card>
  )
}
