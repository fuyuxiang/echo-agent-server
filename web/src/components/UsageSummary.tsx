import { Card, Col, Row, Statistic } from 'antd'
import type { ReactElement } from 'react'
import { Link } from 'react-router-dom'
import type { UsageRanking } from '../api/operations'
import { fmtTokenCount } from '../utils/format'

type MetricValue = number | string | ReactElement

export function renderTokenCount(value: number | null | undefined) {
  return value == null ? '—' : <span title={`${value.toLocaleString('zh-CN')} Token`}>{fmtTokenCount(value)}</span>
}

export function UsageStatistic({ label, value }: { label: string; value: MetricValue }) {
  return typeof value === 'object'
    ? <Statistic title={label} formatter={() => value} />
    : <Statistic title={label} value={value} />
}

export function UsageMetrics({ items }: { items: [string, MetricValue][] }) {
  return (
    <Row className="echo-metrics" gutter={[16, 16]}>
      {items.map(([label, value]) => (
        <Col key={label} xs={12} lg={6}>
          <Card><UsageStatistic label={label} value={value} /></Card>
        </Col>
      ))}
    </Row>
  )
}

export function UsageUser({ user }: { user: UsageRanking }) {
  const name = user.displayName ?? user.username
  if (user.userDeleted) return <span>{name}（已删除）</span>
  return user.userId ? <Link to={`/users/${user.userId}`}>{name}</Link> : <>系统任务</>
}
