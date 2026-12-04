import { Card } from 'antd'
import {
  ApiOutlined, ArrowRightOutlined, CheckCircleOutlined, ClockCircleOutlined, FileTextOutlined,
  RightOutlined, SafetyOutlined, SyncOutlined, ToolOutlined, UnorderedListOutlined, WalletOutlined,
} from '@ant-design/icons'
import { Link } from 'react-router-dom'
import { getWorkspace } from '../api/operations'
import PageHeader from '../components/PageHeader'
import { LoadingState, RefreshButton, RemoteError } from '../components/PageFeedback'
import { useRemote } from '../hooks/useRemote'
import { documentStatus, fmtTime } from '../utils/format'

const formatNumber = (value?: number | null) => value == null ? '—' : value.toLocaleString('zh-CN')

export default function Workspace() {
  const { data, loading, error, reload } = useRemote(getWorkspace)
  const tasks = data ? [
    { title: '安全检查异常', count: data.operations.safetyFailed, detail: '恢复检查服务或跟进异常', to: '/security?view=attention', icon: SafetyOutlined },
    { title: '文档处理失败', count: data.operations.failedJobs, detail: '定位解析或索引失败原因', to: '/jobs?state=failed', icon: UnorderedListOutlined },
    { title: '到期经验待复核', count: data.memories.expired ?? 0, detail: '复核经验的适用范围和时效', to: '/memories?expired=true', icon: ClockCircleOutlined },
    { title: '模型用量待核对', count: data.operations.unsettledCalls, detail: '根据上游记录核对实际用量', to: '/usage?state=unsettled&tab=calls', icon: WalletOutlined },
    { title: '知识维护事项', count: data.operations.openMaintenance, detail: '补充知识并记录复测结果', to: '/quality?tab=maintenance', icon: ToolOutlined },
  ].filter(task => task.count > 0) : []
  const connection = data?.model?.connection
  const verification = connection ? connection.success ? '验证通过' : '验证失败' : '尚未验证'

  return (
    <>
      <PageHeader
        title="工作台"
        description="跟进异常，查看共享知识与模型服务的运行情况。"
        actions={
          <>
            {data?.updatedAt && <span className="echo-muted">更新于 {fmtTime(data.updatedAt)}</span>}
            <RefreshButton loading={loading} reload={() => void reload()} />
          </>
        }
      />
      <div className="echo-stack">
        <RemoteError error={error} reload={() => void reload()} title={data ? '刷新失败，当前显示上次加载的数据' : '工作台加载失败'} />
        {!data && loading && <LoadingState label="正在加载工作台…" />}
        {data && (
          <div className="echo-workbench-grid">
            <div className="echo-stack">
              <Card className="echo-workbench-card" title="需要处理">
                {tasks.length > 0 ? (
                  <ul className="echo-workbench-list">
                    {tasks.map(task => (
                      <li key={task.title}>
                        <Link to={task.to} className="echo-workbench-row">
                          <span className="echo-tile-icon"><task.icon /></span>
                          <span className="echo-workbench-row__text">
                            <strong>{task.title}</strong><small>{task.detail}</small>
                          </span>
                          <span className="echo-count echo-count--attention">{formatNumber(task.count)}</span>
                          <RightOutlined className="echo-row-arrow" />
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : <div className="echo-workbench-clear"><CheckCircleOutlined /> 当前没有需要人工处理的事项</div>}
                {(data.operations.safetyPending > 0 || data.operations.isolated > 0) && (
                  <div className="echo-workbench-card__footer echo-workbench-links">
                    {data.operations.safetyPending > 0 && <Link to="/security?view=all"><SyncOutlined /> 自动检查中 <b>{formatNumber(data.operations.safetyPending)}</b></Link>}
                    {data.operations.isolated > 0 && <Link to="/security?view=isolated">隔离记录 <b>{formatNumber(data.operations.isolated)}</b></Link>}
                  </div>
                )}
              </Card>
              {data.recent.length > 0 && (
                <Card className="echo-workbench-card" title="最近更新的共享文档" extra={<Link to="/documents">文档库 <ArrowRightOutlined /></Link>}>
                  <ul className="echo-workbench-list">
                    {data.recent.map(document => {
                      const status = documentStatus(document.status)
                      return (
                        <li key={document.id}>
                          <Link to={`/documents?docId=${encodeURIComponent(document.id)}`} className="echo-workbench-row">
                            <span className="echo-tile-icon"><FileTextOutlined /></span>
                            <span className="echo-workbench-row__text"><strong>{document.title}</strong><small>{fmtTime(document.updatedAt)}</small></span>
                            <span className="echo-doc-state" data-tone={status.color}>{status.label}</span>
                            <RightOutlined className="echo-row-arrow" />
                          </Link>
                        </li>
                      )
                    })}
                  </ul>
                </Card>
              )}
            </div>
            <div className="echo-stack">
              <Card className="echo-workbench-card" title="模型与设备" extra={<Link to="/model-config">连接设置 <ArrowRightOutlined /></Link>}>
                <dl className="echo-workbench-facts">
                  <div>
                    <dt>上游连接</dt>
                    <dd>
                      <span className="echo-connection" data-state={connection ? connection.success ? 'success' : 'error' : 'unknown'}>
                        <ApiOutlined /> {verification}
                      </span>
                    </dd>
                  </div>
                  {connection && <div><dt>上次验证</dt><dd>{fmtTime(connection.checkedAt)}</dd></div>}
                  {data.model && <div><dt>近 24 小时成功调用 / 总调用</dt><dd><Link to="/usage">{formatNumber(data.model.successful)} / {formatNumber(data.model.calls)}</Link></dd></div>}
                  {data.coverage && <div><dt>已上报设备 / 已知设备</dt><dd><Link to="/clients">{formatNumber(data.coverage.reported)} / {formatNumber(data.coverage.total)}</Link></dd></div>}
                </dl>
              </Card>
              <Card className="echo-workbench-card" title="共享知识">
                <dl className="echo-workbench-facts">
                  <div><dt>可检索文档</dt><dd><Link to="/documents?status=ready">{formatNumber(data.documents.ready ?? 0)} 份</Link></dd></div>
                  <div><dt>在库经验</dt><dd><Link to="/memories">{formatNumber(data.memories.total)} 条</Link></dd></div>
                </dl>
                {data.quality && data.quality.total > 0 && (
                  <div className="echo-workbench-card__footer">
                    <Link to="/quality">近 30 天知识复用 <ArrowRightOutlined /></Link>
                  </div>
                )}
              </Card>
            </div>
          </div>
        )}
      </div>
    </>
  )
}
