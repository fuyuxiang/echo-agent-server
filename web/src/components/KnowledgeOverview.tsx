import { CheckCircleOutlined, CommentOutlined, FileTextOutlined, MessageOutlined } from '@ant-design/icons'
import { Tooltip } from 'antd'
import { useState } from 'react'
import type { KnowledgeSummary } from '../api/operations'
import { fmtPercent } from '../utils/format'

const number = (value: number) => value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })

function DailyQuestions({ days }: { days: NonNullable<KnowledgeSummary['trend']> }) {
  const [focusIndex, setFocusIndex] = useState(days.length - 1)
  const peak = Math.max(1, ...days.map(day => day.total))
  const intervals = Math.min(3, peak)
  const unit = Math.max(1, 10 ** Math.floor(Math.log10(peak / intervals)))
  const step = Math.ceil(peak / intervals / unit) * unit
  const scale = intervals * step

  return (
    <div className="echo-questions-plot">
      <div className="echo-questions-axis" aria-hidden="true">
        {Array.from({ length: intervals + 1 }, (_, i) => (
          <span key={i}>{number((intervals - i) * step)}</span>
        ))}
      </div>
      <div className="echo-questions-chart">
        <div className="echo-questions-grid" aria-hidden="true">
          {Array.from({ length: intervals + 1 }, (_, i) => <i key={i} />)}
        </div>
        <ol aria-label="每日提问量，按左右方向键切换日期">
          {days.map(({ day, total, answered }, index) => {
            const label = `${day} 提问 ${number(total)} 次，已解答 ${number(answered)} 次，未解答 ${number(total - answered)} 次`
            return (
              <Tooltip key={day} title={label} trigger={['hover', 'focus', 'click']} mouseEnterDelay={0}>
                <li
                  tabIndex={index === focusIndex ? 0 : -1}
                  onFocus={() => setFocusIndex(index)}
                  aria-label={label}
                  onKeyDown={event => {
                    const current = event.currentTarget
                    const next = event.key === 'ArrowLeft' ? current.previousElementSibling
                      : event.key === 'ArrowRight' ? current.nextElementSibling : null
                    if (next instanceof HTMLElement) {
                      event.preventDefault()
                      next.focus()
                    }
                  }}
                >
                  <div className="echo-questions-bar" style={{ height: `${100 * total / scale}%` }}>
                    <i style={{ height: `${total ? 100 * answered / total : 0}%` }} />
                  </div>
                </li>
              </Tooltip>
            )
          })}
        </ol>
        <div className="echo-questions-dates" aria-hidden="true">
          {Array.from({ length: 5 }, (_, i) => (
            <span key={i}>{days[Math.round(i * (days.length - 1) / 4)].day.slice(5).replace('-', '/')}</span>
          ))}
        </div>
      </div>
    </div>
  )
}

export default function KnowledgeOverview({ summary }: { summary: KnowledgeSummary }) {
  const { windowDays, total, answered, cited, feedback, negative, trend } = summary
  const hasTrend = !!trend?.length
  return (
    <section className="echo-knowledge" aria-label="知识问答" data-trend={hasTrend}>
      <div className="echo-questions">
        <div className="echo-questions-heading">
          <h2>知识问答</h2>
          <span>近 {windowDays} 天</span>
          {hasTrend && <div className="echo-questions-legend"><span>已解答</span><span>未解答</span></div>}
        </div>
        {hasTrend && <DailyQuestions days={trend} />}
      </div>
      <dl className="echo-knowledge-metrics">
        <div>
          <dt><MessageOutlined />提问总量</dt>
          <dd>{number(total)} <small>次</small></dd>
          <dd>{total < 20 ? '样本较少，仅供参考' : `日均 ${number(total / windowDays)} 次`}</dd>
        </div>
        <div>
          <dt><CheckCircleOutlined />解答率</dt>
          <dd>{fmtPercent(answered / total)}</dd>
          <dd>{number(total - answered)} 次未解答</dd>
        </div>
        <div>
          <dt><FileTextOutlined />被引用的共享文档</dt>
          <dd>{number(cited.documents)} <small>份</small></dd>
          <dd>涉及 {number(cited.answers)} 次问答</dd>
        </div>
        <div>
          <dt><CommentOutlined />负面反馈率</dt>
          <dd>{fmtPercent(feedback && negative != null ? negative / feedback : null)}</dd>
          <dd>{feedback ? `${number(feedback)} 条反馈 · 覆盖 ${fmtPercent(feedback / total)}` : '暂无反馈'}</dd>
        </div>
      </dl>
    </section>
  )
}
