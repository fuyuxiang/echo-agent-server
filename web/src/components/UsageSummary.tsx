import { Card, Col, Row, Statistic } from 'antd'
import { Link } from 'react-router-dom'
import type { UsageRanking } from '../api/operations'

export function UsageMetrics({ items }: { items: [string, number | string][] }) {
  return (
    <Row className="echo-metrics" gutter={[16, 16]}>
      {items.map(([label, value]) => (
        <Col key={label} xs={12} lg={6}>
          <Card><Statistic title={label} value={value} /></Card>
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
