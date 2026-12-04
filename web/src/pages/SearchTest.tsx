import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Alert, Button, Card, Input, Switch, Tag } from 'antd'
import { FileTextOutlined, SearchOutlined } from '@ant-design/icons'
import * as api from '../api'
import { EmptyState, LoadingState } from '../components/PageFeedback'
import { memoryKindLabel } from '../utils/format'

type Result = Awaited<ReturnType<typeof api.retrieve>>
type Request = { query: string; multiHop: boolean }
type Run = Request & (
  | { status: 'pending' }
  | { status: 'failed' }
  | { status: 'done'; result: Result }
)

const scopeLabels: Record<string, string> = { org: '全公司', team: '团队', personal: '个人' }

export default function SearchTest() {
  const [input, setInput] = useState('')
  const [multiHop, setMultiHop] = useState(false)
  const [run, setRun] = useState<Run>()
  const loading = run?.status === 'pending'

  const search = async ({ query, multiHop }: Request) => {
    if (!query || loading) return
    setRun({ status: 'pending', query, multiHop })
    try {
      const result = await api.retrieve({ query, limit: 8, multiHop })
      setRun({ status: 'done', query, multiHop, result })
    } catch {
      setRun({ status: 'failed', query, multiHop })
    }
  }

  const submit = () => void search({ query: input.trim(), multiHop })

  return (
    <div className="echo-stack">
      <Card className="echo-retrieval-input">
        <form onSubmit={event => { event.preventDefault(); submit() }}>
          <label htmlFor="retrieval-query">验证问题</label>
          <Input.TextArea
            id="retrieval-query"
            aria-describedby="retrieval-permissions"
            placeholder="输入一个员工可能会问的问题"
            autoSize={{ minRows: 3, maxRows: 8 }}
            value={input}
            onChange={event => setInput(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey) || event.nativeEvent.isComposing) return
              event.preventDefault()
              submit()
            }}
          />
          <p id="retrieval-permissions" className="echo-help">检索范围取决于当前账号的可见范围和密级。</p>
          <div className="echo-retrieval-input__actions">
            <div className="echo-retrieval-input__mode">
              <Switch id="retrieval-multi-hop" size="small" checked={multiHop} onChange={setMultiHop} />
              <label htmlFor="retrieval-multi-hop">多跳检索</label>
            </div>
            <Button type="primary" htmlType="submit" icon={<SearchOutlined aria-hidden />} loading={loading} disabled={!input.trim()}>
              开始检索
            </Button>
          </div>
        </form>
      </Card>
      {run?.status === 'pending' && <LoadingState label="正在检索知识…" />}
      {run?.status === 'failed' && (
        <Alert
          type="error"
          showIcon
          message="检索失败"
          description={<>未能完成「{run.query}」的检索，请重试。</>}
          action={<Button onClick={() => void search(run)}>重试</Button>}
        />
      )}
      {run?.status === 'done' && <SearchResults run={run} />}
    </div>
  )
}

function SearchResults({ run }: { run: Extract<Run, { status: 'done' }> }) {
  const { chunks, memories, suggestAsk, diagnostics } = run.result

  return (
    <div className="echo-retrieval-results">
      <Card title="检索结果" className="echo-retrieval-evidence">
        <div className="echo-retrieval-result-head" role="status">
          <strong>{run.query}</strong>
          <span className="echo-muted">{run.multiHop ? '多跳检索' : '标准检索'} · {chunks.length} 个文档片段 · {memories.length} 条组织经验</span>
        </div>
        {chunks.length === 0 && memories.length === 0 && (
          <EmptyState
            title="未找到相关知识"
            description={suggestAsk?.length ? `可联系 ${suggestAsk.map(person => person.displayName).join('、')}` : '请尝试更具体的关键词或核对可见范围。'}
          />
        )}
        {chunks.length > 0 && (
          <ol className="echo-retrieval-sources" aria-label="命中的文档片段">
            {chunks.map(chunk => (
              <li key={chunk.chunkId}>
                <div className="echo-retrieval-source__heading">
                  <FileTextOutlined aria-hidden />
                  <Link to={`/documents?docId=${encodeURIComponent(chunk.docId)}`}>{chunk.docTitle}</Link>
                  {chunk.stale && <Tag color="warning">可能过时</Tag>}
                </div>
                <div className="echo-retrieval-source__meta echo-muted">
                  <span>{scopeLabels[chunk.scopeKind] ?? chunk.scopeKind}</span>
                  {chunk.citation.page != null && <span>第 {chunk.citation.page} 页</span>}
                  {chunk.citation.heading && <span>{chunk.citation.heading}</span>}
                  {chunk.owner && <span>维护人 {chunk.owner.displayName}</span>}
                  <span>相关度 {chunk.score.toFixed(3)}</span>
                </div>
                <p>{chunk.text}</p>
              </li>
            ))}
          </ol>
        )}
        {memories.length > 0 && (
          <section className="echo-retrieval-memories" aria-label="命中的组织经验">
            <h2>组织经验</h2>
            <ul className="echo-retrieval-sources">
              {memories.map(memory => (
                <li key={memory.id}>
                  <Tag>{memoryKindLabel(memory.kind)}</Tag>
                  <Link to={`/memories?memoryId=${encodeURIComponent(memory.id)}`}>{memory.content}</Link>
                </li>
              ))}
            </ul>
          </section>
        )}
      </Card>
      <Card title="执行诊断" className="echo-workbench-card">
        <dl className="echo-workbench-facts">
          <div><dt>检索总耗时</dt><dd>{diagnostics.totalMs} ms</dd></div>
          <div><dt>关键词召回</dt><dd>{diagnostics.bm25Hits} 条</dd></div>
          <div><dt>向量召回</dt><dd>{diagnostics.vecHits} 条</dd></div>
          <div><dt>融合候选</dt><dd>{diagnostics.fusedCandidates} 条</dd></div>
          <div>
            <dt>精排</dt>
            <dd>{diagnostics.rerankSkipped ? <Tag color="warning">已跳过</Tag> : `${diagnostics.rerankMs} ms`}</dd>
          </div>
        </dl>
        {diagnostics.bm25Hits === 0 && diagnostics.vecHits > 0 && (
          <div className="echo-workbench-card__footer echo-help">关键词召回无命中。可核对文档索引与关键词写法。</div>
        )}
      </Card>
    </div>
  )
}
