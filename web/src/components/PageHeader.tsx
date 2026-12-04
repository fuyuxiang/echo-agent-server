import type { ReactNode } from 'react'

type Props = {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
}

export default function PageHeader({ title, description, actions }: Props) {
  return (
    <header className="echo-page-heading">
      <div className="echo-page-heading__copy">
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="echo-page-heading__actions">{actions}</div>}
    </header>
  )
}
