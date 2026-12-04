import type { ReactNode } from 'react'

export default function DataPanel({ toolbar, selection, children }: {
  toolbar?: ReactNode
  selection?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="echo-data-panel">
      {toolbar && <div className="echo-data-panel__toolbar">{toolbar}</div>}
      {selection && <div className="echo-data-panel__selection">{selection}</div>}
      {children}
    </div>
  )
}
