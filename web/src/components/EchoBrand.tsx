export default function EchoBrand({ compact = false }: { compact?: boolean }) {
  return (
    <span className="echo-brand" aria-label="Echo Agent">
      <span className="echo-brand__mark" aria-hidden="true"><i /><i /><i /></span>
      {!compact && <span className="echo-brand__name">Echo <span>Agent</span></span>}
    </span>
  )
}
