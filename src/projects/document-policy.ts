import type { DB } from '../db/index.js'

export function isProjectScope(db: DB, scopeId: string) {
  // Even a deleted project must never fall back to the independent library's services.
  return !!db.prepare('SELECT 1 FROM projects WHERE scope_id=?').get(scopeId)
}

type ProjectAsset = {
  status: string; ftsStatus: string; vectorStatus: string
  visualStatus: 'not_required' | 'unavailable' | 'unverified'
}

export function projectDocumentState<T extends ProjectAsset>(asset: T) {
  const indexStatus = asset.status === 'pending' ? 'pending'
    : asset.status === 'failed' ? 'failed'
    : asset.status !== 'ready' ? 'indexing'
    : asset.ftsStatus !== 'ready' ? 'unavailable'
    : asset.visualStatus === 'unavailable' || asset.vectorStatus !== 'ready' ? 'partial'
    : 'ready'
  return {...asset, storageStatus:'saved' as const, indexStatus}
}
