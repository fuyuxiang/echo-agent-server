import { ArrowRightOutlined } from '@ant-design/icons'
import { Card, Segmented, Table } from 'antd'
import { Link, useSearchParams } from 'react-router-dom'
import { getUsage, type WorkspaceUsage } from '../api/operations'
import { LoadingState, RefreshButton, RemoteError } from '../components/PageFeedback'
import PageHeader from '../components/PageHeader'
import { renderTokenCount, UsageMetrics, UsageUser } from '../components/UsageSummary'
import UsageTrend from '../components/UsageTrend'
import { useRemote } from '../hooks/useRemote'
import { fmtPercent, fmtTime } from '../utils/format'
import { actualTokens, usageFrom, workspacePeriod, workspacePeriods } from '../utils/usage'

const number = (value: number) => value.toLocaleString('zh-CN')
const rank = { title: '排名', width: 52, render: (_: unknown, __: unknown, index: number) => index + 1 }
const tokens = { title: 'Token 消耗', dataIndex: 'totalTokens', align: 'right' as const, render: renderTokenCount }

export default function Workspace() {
  const [search, setSearch] = useSearchParams()
  const period = workspacePeriod(search)
  const { data: result, loading, error, reload } = useRemote(async () => ({
    period, usage: await getUsage({ view: 'workspace', from: usageFrom(period) }) as WorkspaceUsage,
  }), [period])
  const data = result?.period === period ? result.usage : null
  const viewAll = (tab: string) => (
    <Link to={`/usage?tab=${tab}&period=${period}`}>查看全部 <ArrowRightOutlined /></Link>
  )

  return (
    <>
      <PageHeader
        title="工作台"
        description={data && `已启用账号 ${number(data.activity.totalUsers)} 个 · 更新于 ${fmtTime(data.updatedAt)}`}
        actions={
          <>
            <Segmented
              aria-label="统计周期" options={workspacePeriods} value={period}
              onChange={value => setSearch({ period: value }, { replace: true })}
            />
            <RefreshButton loading={loading} reload={() => void reload()} />
          </>
        }
      />
      <div className="echo-stack">
        <RemoteError error={error} reload={() => void reload()} title={data ? '刷新失败，当前显示上次加载的数据' : '工作台加载失败'} />
        {!data && loading && <LoadingState label="正在加载工作台…" />}
        {data && (
          <>
            <UsageMetrics items={[
              ['Token 消耗', renderTokenCount(actualTokens(data))],
              ['模型调用次数', data.summary.calls],
              ['活跃用户数', data.activity.activeUsers],
              ['用户使用率', fmtPercent(data.activity.totalUsers ? data.activity.activeUsers / data.activity.totalUsers : null)],
            ]} />
            <UsageTrend items={data.trend} showDailyData={false} />
            <div className="echo-workbench-grid">
              <Card className="echo-workbench-card" title="用户 Token 使用排名 TOP 10" extra={viewAll('ranking')}>
                <Table
                  size="small" rowKey="userId" dataSource={data.rankings} pagination={false} scroll={{ x: 430 }}
                  locale={{ emptyText: '暂无可排名的用户用量' }}
                  columns={[
                    rank,
                    { title: '用户', ellipsis: true, render: (_, user) => <UsageUser user={user} /> },
                    { title: '所属部门', dataIndex: 'departmentName', ellipsis: true, render: name => name ?? '未分配' },
                    tokens,
                    { title: '调用次数', dataIndex: 'calls', align: 'right', render: number },
                  ]}
                />
              </Card>
              <Card className="echo-workbench-card" title="部门 Token 使用排名 TOP 10" extra={viewAll('departments')}>
                <Table
                  size="small" rowKey={row => `${row.departmentId}-${row.name}`} dataSource={data.departments}
                  pagination={false} scroll={{ x: 430 }} locale={{ emptyText: '暂无可排名的部门用量' }}
                  columns={[
                    rank,
                    { title: '部门', dataIndex: 'name', ellipsis: true },
                    tokens,
                    { title: '活跃人数', dataIndex: 'activeUsers', align: 'right', render: number },
                    { title: '人均消耗', align: 'right', render: (_, row) => renderTokenCount(row.activeUsers ? Math.round(row.totalTokens / row.activeUsers) : null) },
                  ]}
                />
              </Card>
            </div>
          </>
        )}
      </div>
    </>
  )
}
