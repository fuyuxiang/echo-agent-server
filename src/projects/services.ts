import { sourceTypeFromName } from '../kb/ingest/parse.js'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ProjectConversation } from './conversation.js'

export type Project = {
  id: string; scopeId: string; name: string; goal: string; ownerId: string
  revision: number; updatedAt: number; deletedAt: number | null
}
export type Role = 'admin' | 'collaborator' | 'viewer'
export class ProjectError extends Error { constructor(readonly status: number, message: string) { super(message) } }

export interface ProjectServices {
  app: FastifyInstance
  db: FastifyInstance['deps']['db']
  route: (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, handler: (req: FastifyRequest) => unknown | Promise<unknown>) => void
  actor: (req: FastifyRequest) => string
  pid: (req: FastifyRequest) => string
  project: (id: string, actor: string, write?: boolean, admin?: boolean, includeDeleted?: boolean) => Project & {role: Role}
  conversation: ProjectConversation
  event: (project: Project, actor: string, kind: string, resource: string) => void
  snapshot: (project: Project, userId: string) => Project & {
    tasks: { id: string; revision: number; status: string; assigneeId: string | null }[]
    assets: unknown[]; members: unknown[]; runs: unknown[]; decisions: unknown[]
  }
}

// Keep the original bytes. Project HTML reports are scanned and indexed as
// plain text and downloaded as attachments, never served as active content.
export function projectSourceType(name: string) {
  return /\.html$/i.test(name) ? 'txt' as const : sourceTypeFromName(name)
}
