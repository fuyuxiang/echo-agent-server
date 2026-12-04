import { Alert, Button, Empty, Spin } from 'antd'
import { ReloadOutlined } from '@ant-design/icons'
import type { ReactNode } from 'react'

export function LoadingState({ label = '正在加载…' }: { label?: string }) {
  return <div className="echo-loading" role="status"><Spin size="small" />{label}</div>
}

export function EmptyState({ title, description, action }: { title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={<><strong>{title}</strong>{description && <div className="echo-help">{description}</div>}</>}
    >
      {action}
    </Empty>
  )
}

export function RemoteError({ error, reload, title = '暂时无法加载' }: {
  error?: string
  reload: () => void
  title?: string
}) {
  return error ? <Alert type="error" showIcon message={title} description={error} action={<Button onClick={reload}>重试</Button>} /> : null
}

export function RefreshButton({ reload, loading }: { reload: () => void; loading?: boolean }) {
  return <Button icon={<ReloadOutlined aria-hidden />} loading={loading} onClick={reload}>刷新</Button>
}
