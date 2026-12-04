import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Descriptions, Drawer, Select, Space, Table, Tag, message } from 'antd'
import { Link, useSearchParams } from 'react-router-dom'
import { getJobs, retryJob, type ProcessingJob } from '../api/operations'
import DataPanel from '../components/DataPanel'
import { RefreshButton, RemoteError } from '../components/PageFeedback'
import { useRemote } from '../hooks/useRemote'
import { fmtTime } from '../utils/format'

const states = {
  queued: { label: '排队中', color: 'default' },
  running: { label: '处理中', color: 'processing' },
  failed: { label: '处理失败', color: 'error' },
  done: { label: '已完成', color: 'success' },
}
const stages: Record<string, string> = { parse: '解析', chunk: '分块', embed: '索引', finalize: '完成校验' }
type JobState = ProcessingJob['state']

function JobStatus({ state }: { state: JobState }) {
  return <Tag color={states[state]?.color}>{states[state]?.label ?? state}</Tag>
}

export default function Jobs() {
  const [search, setSearch] = useSearchParams()
  const [page, setPage] = useState(1)
  const [detail, setDetail] = useState<ProcessingJob>()
  const [retrying, setRetrying] = useState<string>()
  const requestedState = search.get('state')
  const state = requestedState && Object.prototype.hasOwnProperty.call(states, requestedState) ? requestedState as JobState : undefined
  const { data, error, loading, reload } = useRemote(async () => ({
    ...await getJobs({ page, state }),
    requestedPage: page,
    requestedState: state,
  }), [page, state])
  const latestReload = useRef(reload)
  latestReload.current = reload
  const visibleData = data?.requestedPage === page && data.requestedState === state ? data : null
  const items = visibleData?.items ?? []
  const active = items.some(job => job.state === 'queued' || job.state === 'running')
  const current = detail && (items.find(job => job.id === detail.id) ?? detail)

  useEffect(() => { setPage(1) }, [state])

  useEffect(() => {
    if (!active || loading || error) return
    const timer = window.setTimeout(() => void reload(), 5000)
    return () => window.clearTimeout(timer)
  }, [active, loading, error, reload])

  const retry = async (job: ProcessingJob) => {
    if (retrying) return
    setRetrying(job.id)
    try {
      await retryJob(job.id)
      message.success('任务已重新入队')
      setDetail(current => current?.id === job.id ? undefined : current)
      await latestReload.current()
    } catch {
      // 客户端显示服务端的失败原因。
    } finally {
      setRetrying(undefined)
    }
  }

  return (
    <div className="echo-stack">
      <RemoteError error={error} reload={() => void reload()} />
      <DataPanel toolbar={
        <div className="echo-section-top">
          <Space wrap>
            <Select
              allowClear
              aria-label="任务状态"
              placeholder="全部任务状态"
              style={{ width: 168 }}
              value={state}
              onChange={value => {
                setPage(1)
                const next = new URLSearchParams(search)
                if (value) next.set('state', value)
                else next.delete('state')
                setSearch(next)
              }}
              options={Object.entries(states).map(([value, { label }]) => ({ value, label }))}
            />
            {active && <span className="echo-muted">有任务进行中，每 5 秒刷新</span>}
          </Space>
          <RefreshButton loading={loading && !visibleData} reload={() => void reload()} />
        </div>
      }>
        <Table<ProcessingJob>
          scroll={{ x: 800 }}
          rowKey="id"
          loading={loading && !visibleData}
          dataSource={items}
          locale={{ emptyText: state === 'failed' ? '当前没有处理失败的文档' : '暂无符合条件的处理任务' }}
          pagination={{ current: page, pageSize: 25, total: visibleData?.total ?? 0, onChange: setPage, showSizeChanger: false }}
          columns={[
            { title: '文档', dataIndex: 'title', render: (title: string, job) => <Link to={`/documents?docId=${encodeURIComponent(job.docId)}`}>{title}</Link> },
            { title: '阶段', dataIndex: 'stage', width: 96, render: (stage: string) => stages[stage] ?? stage },
            { title: '状态', dataIndex: 'state', width: 112, render: (value: JobState) => <JobStatus state={value} /> },
            { title: '错误原因', dataIndex: 'lastError', width: 180, ellipsis: true, render: (value: string | null) => value || '—' },
            { title: '更新时间', dataIndex: 'updatedAt', width: 152, render: fmtTime },
            { title: '操作', width: 120, render: (_, job) => (
              <Space size={4}>
                <Button type="link" size="small" onClick={() => setDetail(job)}>详情</Button>
                {job.state === 'failed' && <Button type="link" size="small" loading={retrying === job.id} disabled={!!retrying && retrying !== job.id} onClick={() => void retry(job)}>重试</Button>}
              </Space>
            ) },
          ]}
        />
      </DataPanel>
      <Drawer
        title="文档处理详情"
        width={560}
        open={!!current}
        onClose={() => setDetail(undefined)}
        extra={current?.state === 'failed' && <Button type="primary" loading={retrying === current.id} onClick={() => void retry(current)}>重试任务</Button>}
      >
        {current && <div className="echo-stack">
          <Descriptions column={1} bordered size="small" items={[
            { key: 'document', label: '文档', children: <Link to={`/documents?docId=${encodeURIComponent(current.docId)}`}>{current.title}</Link> },
            { key: 'stage', label: '处理阶段', children: stages[current.stage] ?? current.stage },
            { key: 'state', label: '任务状态', children: <JobStatus state={current.state} /> },
            ...(current.state === 'failed' ? [{ key: 'attempts', label: '阶段累计尝试次数', children: current.attempts }] : []),
            { key: 'time', label: '更新时间', children: fmtTime(current.updatedAt) },
          ]} />
          {current.lastError && <Alert showIcon type={current.state === 'failed' ? 'error' : 'warning'} message="最近一次错误" description={<span className="echo-job-error">{current.lastError}</span>} />}
          {current.state === 'failed' && <div className="echo-help">重试会重新入队。新版本处理完成前，已有可用版本继续提供检索。</div>}
        </div>}
      </Drawer>
    </div>
  )
}
