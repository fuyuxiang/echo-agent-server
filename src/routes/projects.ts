import { registerChatPromotion, projectAssetOrigins } from '../projects/chat-promotion.js'
import { registerChatLibrary } from '../projects/chat-library.js'
import {projectSourceType,ProjectError,type Project,type Role,type ProjectServices} from '../projects/services.js'
import {registerAssignments,assignmentFields,assignmentVisible,postTaskProgress} from '../projects/assignments.js'
import {registerDeliveries,deliveryFields,publishedDelivery} from '../projects/deliveries.js'
import {registerExecution,publicExecutionReport,executionFields,claimSchema,protectChange,reserveExecution,admitExecution} from '../projects/execution.js'
import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProjectConversation, ProjectChatFault } from '../projects/conversation.js'
import { echoRequest } from '../projects/conversation-analysis.js'
import { chatFileInput, scanChatFiles } from '../projects/conversation-files.js'
import { ProjectModelId } from '../config.js'
import { resolveChatConfig } from '../models/chat-config.js'
import { settings as gatewaySettings, usageContext } from '../gateway/usage.js'
import {
 canUseProjectKnowledgeScope, presentProjectSettings, projectAudienceClearance, projectConversationVisibility, projectKnowledgeScopes, ProjectSettingsFault,
 readProjectSettings, updateProjectSettings
} from '../projects/conversation-settings.js'
import type { AuthedRequest } from '../auth/jwt.js'
import { ok, fail } from '../reply.js'
import { createDocumentFamily } from '../dao/documents.js'
import { recordProjectEvent, removeProjectMember } from '../dao/projects.js'
import { enqueueIngest } from '../kb/ingest/worker.js'

import { projectDocumentState } from '../projects/document-policy.js'
import { sourceCapabilityError } from '../kb/ingest/capabilities.js'
import { scanDocument } from '../security/content-scanner.js'
import { canAccessDocument, loadAccessContext } from '../auth/scopes.js'
import { documentIsCurrent } from '../dao/documents.js'
import type { RetrievedChunk } from '../kb/retrieve/index.js'
import { evidenceFromChunks, fallbackPlan, generateAnswerDraft, renderClaims, verifyClaims } from '../kb/agentic.js'

interface ProjectTaskRow {
 id:string;title:string;description:string;acceptance:string;assigneeId:string|null;assigneeName:string|null;
 status:string;revision:number;updatedAt:number;sourceMessageId:string|null;reviewNote:string;
}
interface ProjectRunRow {
 id:string;taskId:string;actorId:string;sessionId:string;status:string;modelId:string|null;expertName:string|null;
 expertVersion:string|null;summary:string;updatedAt:number;expired:number;
}
interface ProjectDecisionRow {
 id:string;content:string;rationale:string;status:string;sourceTaskId:string|null;sourceDocumentId:string|null;
 supersedesId:string|null;confirmedBy:string|null;revision:number;updatedAt:number;sourceMessageId:string|null;
}

const Revision = z.number().int().positive()
const TaskFields = z.object({
 title: z.string().trim().min(1).max(300), description: z.string().max(12000).default(''),
 acceptance: z.string().max(4000).default(''), assigneeId: z.string().nullable().default(null)
}).strict()
const SourceMessageId = z.string().uuid().nullable().optional()
const AssetRequestKey = z.string().min(1).max(128).regex(/^[A-Za-z0-9_:-]+$/).optional()
const TaskInput = TaskFields.extend({clientRequestId:z.string().uuid().optional(),sourceMessageId:SourceMessageId}).strict()
const TaskPatch = z.object({
 title:z.string().trim().min(1).max(300).optional(),description:z.string().max(12000).optional(),
 acceptance:z.string().max(4000).optional(),assigneeId:z.string().nullable().optional(),
 expectedRevision: Revision,
 reviewNote: z.string().trim().max(2000).optional(),
 status: z.enum(['pending','in_progress','blocked','review','accepted']).optional()
}).strict()
const DecisionInput = z.object({
 content: z.string().trim().min(1).max(8000), rationale: z.string().max(8000).default(''),
 sourceTaskId: z.string().nullable().default(null), sourceDocumentId: z.string().nullable().default(null), sourceMessageId: SourceMessageId, clientRequestId: z.string().uuid().optional()
}).strict()

export function registerProjectRoutes(app: FastifyInstance): void {
 const { db, cfg, storage } = app.deps
 const workflow = () => ({projectChatFileList:true,projectChatFilePromotion:cfg.projectChatFilePromotion,assignmentBatches:true,taskDependencies:true,reviewDocuments:true,executionLeases:true,deliveryEvents:true,
  ...(cfg.projectTaskChatFiles && {projectTaskChatFiles:true,projectTaskReplyFiles:cfg.projectTaskReplyFiles})})
 const conversation = new ProjectConversation(app)
 app.addHook('onReady',async()=>conversation.start())
 app.addHook('onClose',async()=>conversation.stop())

 const actor = (req: FastifyRequest) => (req as AuthedRequest).claims.sub
 const pid = (req: FastifyRequest) => (req.params as { projectId: string }).projectId
 const project = (id: string, userId: string, write = false, admin = false, includeDeleted = false): Project & { role: Role } => {
  const row = db.prepare(`SELECT p.id,p.scope_id AS scopeId,p.name,p.goal,p.owner_id AS ownerId,p.revision,p.updated_at AS updatedAt,p.deleted_at AS deletedAt,m.role
   FROM projects p JOIN project_members m ON m.project_id=p.id JOIN users u ON u.id=m.user_id AND u.status='active'
   WHERE p.id=? AND m.user_id=?`).get(id,userId) as (Project & { role: Role }) | undefined
  if (!row) throw new ProjectError(404,'项目不存在或已失去成员权限')
  if (row.deletedAt !== null && !includeDeleted) throw new ProjectError(410,'共享项目已删除')
  if ((write && row.role==='viewer') || (admin && row.role!=='admin')) throw new ProjectError(403,'当前项目角色无权执行此操作')
  return row
 }
 // Legacy organization authoring endpoints must not turn a project viewer's
 // organization-wide curator/admin role into project write authority. Reading
 // still uses the existing live scope checks; project collaborators write via
 // project endpoints, while generic asset administration requires project admin.
 app.addHook('preHandler',async(req,reply)=>{
  const path=req.url.split('?')[0]
  if(['GET','HEAD','OPTIONS'].includes(req.method)||path.startsWith('/api/v1/projects')||
   ['/api/v1/docs/fetch','/api/v1/knowledge/ask','/api/v1/knowledge/context','/api/v1/retrieve','/mcp'].includes(path))return
  const scopes=new Set<string>()
  if(req.body&&typeof req.body==='object')for(const key of ['scopeId','targetScope','targetScopeId','mergedScopeId']){
   const value=(req.body as Record<string,unknown>)[key];if(typeof value==='string')scopes.add(value)
  }
  const resource=/^\/api\/v1\/(docs|memories|promotions|document-submissions)\/([^/]+)/.exec(path)
  if(resource){
   const tables:Record<string,[string,string]>={docs:['documents','scope_id'],memories:['org_memories','scope_id'],promotions:['promotions','target_scope'],'document-submissions':['document_submissions','target_scope']}
   const [table,column]=tables[resource[1]]
   const row=db.prepare(`SELECT ${column} AS scopeId FROM ${table} WHERE id=?`).get(decodeURIComponent(resource[2])) as {scopeId:string}|undefined
   if(row)scopes.add(row.scopeId)
  }
  for(const scope of scopes){
   const target=db.prepare('SELECT id FROM projects WHERE scope_id=?').get(scope) as {id:string}|undefined
   if(!target)continue
   if(!(req as AuthedRequest).claims){await app.authenticate(req,reply);if(reply.sent)return}
   try{project(target.id,actor(req),true,true)}catch(error){
    if(error instanceof ProjectError)return reply.code(error.status).send(fail(error.status*10,error.message))
    throw error
   }
  }
 })
 const event = (p: Project, userId: string, kind: string, resource: string) => {
  recordProjectEvent(db,p.id,userId,kind,resource)
 }
 const member = (p: Project, id: string | null) => {
  if (id && !db.prepare("SELECT 1 FROM project_members m JOIN users u ON u.id=m.user_id AND u.status='active' WHERE project_id=? AND user_id=?").get(p.id,id))
   throw new ProjectError(400,'负责人必须是有效项目成员')
 }
 const snapshot = (p: Project, userId: string) => {
  const clearance=(db.prepare('SELECT clearance FROM users WHERE id=?').get(userId) as {clearance:number}).clearance
  const sourceVisible = (id: string | null) => conversation.sourceKnowledgeVisible(p, id)
  const verified=new Set<string>(), visibility=new Map<string,boolean>()
  const visible = (id:string) => {
   if(!visibility.has(id)) visibility.set(id,assignmentVisible(services,p,id))
   return visibility.get(id)
  }
  return {
   ...p,...workflow(),
   ...conversation.readState(p,userId),
   automaticMemories:conversation.automaticMemory.snapshot(p.id),
   runs:(db.prepare(`SELECT r.id,r.task_id AS taskId,r.actor_id AS actorId,r.session_id AS sessionId,r.status,r.model_id AS modelId,
    r.expert_name AS expertName,r.expert_version AS expertVersion,r.summary,r.updated_at AS updatedAt,
    (r.status='running' AND c.assignment_id IS NOT NULL AND (e.run_id IS NOT r.id OR e.expires_at<=?)) AS expired
    FROM project_runs r LEFT JOIN project_task_context c ON c.task_id=r.task_id
    LEFT JOIN project_execution_claims e ON e.task_id=r.task_id AND e.project_id=r.project_id
    WHERE r.project_id=? ORDER BY r.updated_at DESC LIMIT 100`).all(Date.now(),p.id) as ProjectRunRow[]).filter(row=>visible(row.taskId))
     .map(({expired,summary,...run})=>({...run,summary:publicExecutionReport(summary),...(expired&&{executionExpired:true})})),
   members:db.prepare(`SELECT m.user_id AS userId,u.username,u.display_name AS displayName,m.role,m.joined_at AS joinedAt,u.status
    FROM project_members m JOIN users u ON u.id=m.user_id WHERE m.project_id=? ORDER BY m.joined_at,m.user_id`).all(p.id),
   tasks:(db.prepare(`SELECT t.id,t.title,t.description,t.acceptance,t.assignee_id AS assigneeId,u.display_name AS assigneeName,t.status,t.revision,t.updated_at AS updatedAt,t.source_message_id AS sourceMessageId,t.review_note AS reviewNote
    FROM project_tasks t LEFT JOIN users u ON u.id=t.assignee_id WHERE project_id=? ORDER BY t.created_at,t.id LIMIT 500`).all(p.id) as ProjectTaskRow[]).filter(row=>visible(row.id)).map(row=>{
     const fields=assignmentFields(db,p.id,row.id)
     return {...row,...fields,...deliveryFields(db,p.id,row.id,userId),publishedDocument:publishedDelivery(db,p.id,row.id),
       ...executionFields(services,p,row.id,userId,Boolean(fields.dependencyIds?.length||fields.inputResources?.length||fields.chatFileInputs?.length),verified)}
   }),
   decisions:(db.prepare(`SELECT id,content,rationale,status,source_task_id AS sourceTaskId,source_document_id AS sourceDocumentId,supersedes_id AS supersedesId,
    confirmed_by AS confirmedBy,revision,updated_at AS updatedAt,source_message_id AS sourceMessageId FROM project_decisions WHERE project_id=? ORDER BY created_at DESC,id LIMIT 500`).all(p.id) as ProjectDecisionRow[]).filter(row=>sourceVisible(row.sourceMessageId)
    && (!row.sourceTaskId||visible(row.sourceTaskId))
    ).map(row=>({...row,history:db.prepare('SELECT revision,content,rationale,status,changed_at AS updatedAt FROM project_decision_history WHERE decision_id=? ORDER BY revision DESC LIMIT 100').all(row.id)})),
   comments:db.prepare(`SELECT c.id,c.content,c.created_at AS createdAt,u.display_name AS actorName FROM project_comments c JOIN users u ON u.id=c.actor_id WHERE c.project_id=? ORDER BY c.created_at DESC,c.id DESC LIMIT 100`).all(p.id),
   assets:(db.prepare(`SELECT d.id,d.owner_id AS ownerId,(SELECT display_name FROM users WHERE id=d.owner_id) AS ownerName,d.family_id AS familyId,d.title,d.version,d.status,d.visual_status AS visualStatus,d.fail_reason AS failReason,d.fts_status AS ftsStatus,d.vector_status AS vectorStatus,
    d.byte_size AS byteSize,d.updated_at AS updatedAt,f.current_document_id AS currentDocumentId
    FROM documents d JOIN document_families f ON f.id=d.family_id WHERE d.scope_id=? AND d.sensitivity<=? AND f.state='active'
    AND d.id=(SELECT x.id FROM documents x WHERE x.family_id=f.id AND x.status!='archived' ORDER BY version DESC,created_at DESC,id DESC LIMIT 1)
    ORDER BY d.updated_at DESC LIMIT 500`).all(p.scopeId,clearance) as (Parameters<typeof projectDocumentState>[0] & {familyId:string;ownerId:string|null})[]).map(projectDocumentState).map(projectAssetOrigins(services,p,userId)),
   events:db.prepare(`SELECT e.id,e.kind,e.resource_id AS resourceId,e.created_at AS createdAt,u.display_name AS actorName
    FROM project_events e JOIN users u ON u.id=e.actor_id WHERE project_id=? ORDER BY e.created_at DESC,e.id DESC LIMIT 100`).all(p.id)
  }
 }
 const route = (method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE',url:string,handler:(req:FastifyRequest,reply:FastifyReply)=>unknown|Promise<unknown>,options:{bodyLimit?:number}={}) => {
  app.route({method,url,...options,preHandler:app.authenticate,handler:async(req,reply)=>{
   try {
    const value=await handler(req,reply)
    if(Buffer.isBuffer(value)) return reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff').type('application/octet-stream').send(value)
    return reply.send(ok(value))
   }
   catch(e) {
    if(e instanceof ProjectError||e instanceof ProjectChatFault||e instanceof ProjectSettingsFault) return reply.code(e.status).send(fail(e.status*10,e.message))
    if(e instanceof z.ZodError) return reply.code(400).send(fail(4001,'项目请求参数不合法'))
    throw e
   }
  }})
 }
 const services:ProjectServices={app,db,route,actor,pid,project,conversation,event,snapshot}
 registerChatLibrary(services)
 registerChatPromotion(services)
 registerAssignments(services)
 registerDeliveries(services)
 registerExecution(services)
 route('GET','/api/v1/projects/capabilities',()=>({version:6,...workflow(),projectConversation:true,projectChatFiles:true,projectDocumentStates:true,projectEchoMainOnly:true,
  ...(cfg.projectEchoAnalysis && {projectEchoAnalysis:true,projectEchoRevision:gatewaySettings(db).revision,projectEchoDocuments:cfg.projectEchoDocuments,
   ...(app.deps.cfg.documentPlanner && app.deps.cfg.projectEchoDocuments && {documentPlanVersion:1})}),
  automaticProjectMemory:true,memberSearch:true,memberRoles:true,idempotentCreate:true,taskIdentity:true,projectComments:true,decisionRevisions:true,projectDeletion:true,projectConversationSettings:true,projectUnread:true}))
 const cursor = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
 const conversationPath = '/api/v1/projects/:projectId/conversation'
 route('GET',conversationPath,req=>{
  const userId=actor(req),current=project(pid(req),userId)
  const paging=z.object({before:cursor,after:cursor,limit:z.coerce.number().int().min(1).max(100).optional()}).strict()
   .refine(v=>v.before===undefined||v.after===undefined).parse(req.query)
  return conversation.list(current,paging,userId)
 })
 route('POST',conversationPath+'/read',req=>{
  const userId=actor(req)
  const {throughSequence}=z.object({throughSequence:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict().parse(req.body)
  return db.transaction(()=>conversation.readThrough(project(pid(req),userId),userId,throughSequence)).immediate()
 })
 route('GET',conversationPath+'/documents',req=>{
  const current=project(pid(req),actor(req))
  const {q,limit}=z.object({q:z.string().trim().min(1).max(200),limit:z.coerce.number().int().min(1).max(100).default(60)})
   .strict().parse(req.query)
  return {ids:conversation.searchDocuments(current,actor(req),q,limit)}
 })
 route('GET',conversationPath+'/files/:fileId',(req,reply)=>{
  const current=project(pid(req),actor(req))
  const {fileId}=z.object({fileId:z.string().uuid()}).parse(req.params)
  const data=conversation.readFile(current,fileId)
  reply.header('Content-Disposition','attachment')
  return data
 })
 route('POST',conversationPath,async req=>{
  const userId=actor(req),current=project(pid(req),userId,true)
  const {files,...message}=z.object({
   clientRequestId:z.string().uuid(),text:z.string().trim().max(8000),
   mentionIds:z.array(z.union([z.literal('echo'),z.string().uuid()])).max(64).default([]),
   replyTo:z.string().uuid().optional(),attachmentIds:z.array(z.string().uuid()).max(12).optional(),
   echoRequest:echoRequest.optional(),
   reviewInput:z.object({revision:z.number().int().positive(),gatewayRevision:z.number().int().positive()}).strict().optional(),
   files:z.array(chatFileInput).max(10).optional(),
   references:z.array(z.object({kind:z.enum(['message','document','task','decision']),id:z.string().uuid(),title:z.string().max(500).optional()}).strict()).max(20).optional()
  }).strict().refine(v=>Boolean(v.text||v.attachmentIds?.length||v.files?.length||v.references?.length)).parse(req.body)
  if(message.echoRequest){
   if(!cfg.projectEchoAnalysis)throw new ProjectError(409,'项目附件分析未开启，请刷新后确认发送范围')
   if(!message.mentionIds.includes('echo'))throw new ProjectError(400,'请明确提及 Echo 后再选择分析内容')
  }
  if(!files?.length)return conversation.send(current,userId,message)
  if(files.length+(message.attachmentIds?.length??0)>10)throw new ProjectError(400,'每条消息最多添加 10 个附件')
  const uploads=await scanChatFiles(files,cfg)
  return conversation.send(project(current.id,userId,true),userId,{...message,files:uploads})
 },{bodyLimit:8*1024*1024})
 route('POST',conversationPath+'/:messageId/retry',req=>{
  const current=project(pid(req),actor(req),true)
  const {messageId}=z.object({messageId:z.string().uuid()}).parse(req.params)
  const count=conversation.retry(current,actor(req),messageId)
  return {queued:count>0,count}
 })
 route('PATCH',conversationPath+'/:messageId',req=>{
  const current=project(pid(req),actor(req),true)
  const {messageId}=z.object({messageId:z.string().uuid()}).parse(req.params)
  const {text,expectedRevision}=z.object({text:z.string().trim().min(1).max(8000),expectedRevision:Revision}).strict().parse(req.body)
  return conversation.updateMessage(current,actor(req),messageId,expectedRevision,text).message
 })
 route('DELETE',conversationPath+'/:messageId',req=>{
  const current=project(pid(req),actor(req),true)
  const {messageId}=z.object({messageId:z.string().uuid()}).parse(req.params)
  const {expectedRevision}=z.object({expectedRevision:z.coerce.number().int().positive()}).strict().parse(req.query)
  const result=conversation.updateMessage(current,actor(req),messageId,expectedRevision)
  if(result.changed)app.audit(req,'project_message_retract',current.id,{messageId})
  return result.message
 })
 route('PUT',conversationPath+'/experts/:expertId',req=>{
  const current=project(pid(req),actor(req),true,true)
  const {expertId}=z.object({expertId:z.string().uuid()}).parse(req.params)
  const input=z.object({
   name:z.string().trim().min(1).max(120),role:z.string().trim().max(400).optional(),
   instructions:z.string().trim().max(12000).optional(),mode:z.enum(['mention','proactive','paused'])
  }).strict().parse(req.body)
  conversation.expertUpsert(current,expertId,input)
  app.audit(req,'project_expert_configure',current.id,{expertId,mode:input.mode})
  return conversation.list(current,{},actor(req))
 })
 route('DELETE',conversationPath+'/experts/:expertId',req=>{
  const current=project(pid(req),actor(req),true,true)
  const {expertId}=z.object({expertId:z.string().uuid()}).parse(req.params)
  conversation.expertRemove(current,expertId)
  app.audit(req,'project_expert_remove',current.id,{expertId})
  return conversation.list(current,{},actor(req))
 })
 route('DELETE',conversationPath+'/experts/:expertId/memory',req=>{
  const current=project(pid(req),actor(req),true,true)
  const {expertId}=z.object({expertId:z.string().uuid()}).parse(req.params)
  conversation.clearExpertMemory(current,expertId)
  app.audit(req,'project_expert_clear_memory',current.id,{expertId})
  return {cleared:true}
 })
 route('GET',conversationPath+'/settings',req=>{
  const current=project(pid(req),actor(req))
  return presentProjectSettings(app.deps,current,current.role==='admin')
 })
 route('PATCH',conversationPath+'/settings',req=>{
  const current=project(pid(req),actor(req),true,true)
  const patch=z.object({
   expectedRevision:Revision,modelId:ProjectModelId.nullable().optional(),
   scopeIds:z.array(z.string().trim().min(1).max(200)).max(20).optional()
  }).strict().refine(value=>value.modelId!==undefined||value.scopeIds!==undefined).parse(req.body)
  if(updateProjectSettings(db,app.deps.cfg,current,actor(req),patch))app.audit(req,'project_conversation_settings',current.id)
  return presentProjectSettings(app.deps,current,true)
 })
 route('GET','/api/v1/projects/:projectId/member-candidates',req=>{
  const p=project(pid(req),actor(req),true,true)
  const {q}=z.object({q:z.string().trim().max(120).default('')}).parse(req.query)
  if(q.length<2)return []
  const pattern=`%${q.replace(/[\\%_]/g,'\\$&')}%`
  return db.prepare(`SELECT u.id AS userId,u.username,u.display_name AS displayName FROM users u
   WHERE u.status='active' AND u.id NOT IN (SELECT user_id FROM project_members WHERE project_id=?)
   AND (u.username LIKE ? ESCAPE '\\' OR u.display_name LIKE ? ESCAPE '\\')
   ORDER BY u.display_name,u.username LIMIT 20`).all(p.id,pattern,pattern)
 })
 route('GET','/api/v1/projects',req=>{
  const userId=actor(req)
  const projects=db.prepare(`SELECT p.id,p.name,p.goal,p.scope_id AS scopeId,p.owner_id AS ownerId,p.revision,p.updated_at AS updatedAt,m.role
   FROM projects p JOIN project_members m ON m.project_id=p.id JOIN users u ON u.id=m.user_id AND u.status='active'
   WHERE m.user_id=? AND p.deleted_at IS NULL ORDER BY p.updated_at DESC LIMIT 500`).all(userId) as Array<Omit<Project,'deletedAt'>&{role:Role}>
  return projects.map(p=>({...p,...conversation.readState(p,userId)}))
 })
 route('POST','/api/v1/projects',req=>{
  const input=z.object({name:z.string().trim().min(1).max(120),goal:z.string().max(12000).default(''),clientRequestId:z.string().uuid().optional()}).strict().parse(req.body)
  const userId=actor(req)
  if(input.clientRequestId){
   const previous=db.prepare('SELECT project_id AS id FROM project_creation_keys WHERE owner_id=? AND request_key=?').get(userId,input.clientRequestId) as {id:string}|undefined
   if(previous)return snapshot(project(previous.id,userId),userId)
  }
  const id=randomUUID(),scopeId=randomUUID(),now=Date.now()
  db.transaction(()=>{
   db.prepare("INSERT INTO scopes(id,kind,name) VALUES (?,'team',?)").run(scopeId,input.name)
   db.prepare('INSERT INTO projects(id,scope_id,name,goal,owner_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id,scopeId,input.name,input.goal,userId,now,now)
   db.prepare("INSERT INTO project_members VALUES (?,?,'admin',?)").run(id,userId,now)
   if(input.clientRequestId)db.prepare('INSERT INTO project_creation_keys(owner_id,request_key,project_id) VALUES (?,?,?)').run(userId,input.clientRequestId,id)
   app.audit(req,'project_create',id,{scopeId})
  })()
  return snapshot(project(id,userId),userId)
 })
 route('GET','/api/v1/projects/:projectId',req=>snapshot(project(pid(req),actor(req)),actor(req)))
 route('POST','/api/v1/projects/:projectId/comments',req=>{
  const p=project(pid(req),actor(req),true)
  const input=z.object({content:z.string().trim().min(1).max(8000),clientRequestId:z.string().uuid()}).strict().parse(req.body)
  const userId=actor(req)
  const old=db.prepare(`SELECT id FROM project_chat_messages
   WHERE project_id=? AND author_id=? AND request_key=? AND request_hash IS NULL`).get(p.id,userId,input.clientRequestId) as {id:string}|undefined
  if(old)return old
  const id=randomUUID()
  db.transaction(()=>{
   db.prepare('INSERT INTO project_comments VALUES (?,?,?,?,?,?)').run(id,p.id,userId,input.content,input.clientRequestId,Date.now())
   conversation.importComment(p,id,userId,input.content,input.clientRequestId)
   event(p,userId,'comment_created',id)
  })()
  return {id}
 })
 route('PATCH','/api/v1/projects/:projectId',req=>{
  const p=project(pid(req),actor(req),true,true)
  const input=z.object({name:z.string().trim().min(1).max(120),goal:z.string().max(12000),expectedRevision:Revision}).strict().parse(req.body)
  db.transaction(()=>{
   const result=db.prepare('UPDATE projects SET name=?,goal=? WHERE id=? AND revision=?').run(input.name,input.goal,p.id,input.expectedRevision)
   if(!result.changes)throw new ProjectError(409,'项目已更新，请刷新后重试')
   db.prepare('UPDATE scopes SET name=? WHERE id=?').run(input.name,p.scopeId)
   event(p,actor(req),'project_updated',p.id)
  })()
  return snapshot(project(p.id,actor(req)),actor(req))
 })
 route('DELETE','/api/v1/projects/:projectId',req=>{
  const {expectedRevision}=z.object({expectedRevision:Revision}).strict().parse(req.body)
  const userId=actor(req)
  return db.transaction(()=>{
   const p=project(pid(req),userId,true,true,true)
   if(p.deletedAt!==null)return {id:p.id}
   const now=Date.now()
   const result=db.prepare(`UPDATE projects SET deleted_at=?,deleted_by=?,updated_at=?,revision=revision+1
    WHERE id=? AND revision=? AND deleted_at IS NULL`).run(now,userId,now,p.id,expectedRevision)
   if(!result.changes)throw new ProjectError(409,'项目已更新，请刷新后重试')
   app.audit(req,'project_delete',p.id,{scopeId:p.scopeId})
   return {id:p.id}
  }).immediate()
 })
 route('POST','/api/v1/projects/:projectId/members',req=>{
  const p=project(pid(req),actor(req),true,true)
  const input=z.object({username:z.string().trim().min(1).max(120),role:z.enum(['admin','collaborator','viewer'])}).strict().parse(req.body)
  const user=db.prepare("SELECT id FROM users WHERE username=? AND status='active'").get(input.username) as {id:string}|undefined
  if(!user)throw new ProjectError(404,'未找到有效的组织成员')
  db.transaction(()=>{
   if(db.prepare('SELECT 1 FROM project_members WHERE project_id=? AND user_id=?').get(p.id,user.id))throw new ProjectError(409,'该成员已在项目中')
   db.prepare('INSERT INTO project_members VALUES (?,?,?,?)').run(p.id,user.id,input.role,Date.now())
   event(p,actor(req),'member_added',user.id);app.audit(req,'project_invite',p.id,{userId:user.id,role:input.role})
  })()
  return snapshot(project(p.id,actor(req)),actor(req))
 })
 route('PATCH','/api/v1/projects/:projectId/members/:userId',req=>{
  const p=project(pid(req),actor(req),true,true),{userId}=req.params as {userId:string}
  const input=z.object({role:z.enum(['admin','collaborator','viewer']),expectedRevision:Revision}).strict().parse(req.body)
  if(userId===p.ownerId)throw new ProjectError(409,'项目负责人权限不能修改')
  db.transaction(()=>{
   const latest=project(p.id,actor(req),true,true)
   if(latest.revision!==input.expectedRevision)throw new ProjectError(409,'项目成员已更新，请刷新后重试')
   const result=db.prepare("UPDATE project_members SET role=? WHERE project_id=? AND user_id=? AND EXISTS(SELECT 1 FROM users WHERE id=? AND status='active')").run(input.role,p.id,userId,userId)
   if(!result.changes)throw new ProjectError(404,'成员不存在或已停用')
   event(p,actor(req),'member_role_updated',userId);app.audit(req,'project_member_role',p.id,{userId,role:input.role})
  })()
  return snapshot(project(p.id,actor(req)),actor(req))
 })
 route('DELETE','/api/v1/projects/:projectId/members/:userId',req=>{
  const p=project(pid(req),actor(req),true,true),{userId}=req.params as {userId:string}
  if(userId===p.ownerId)throw new ProjectError(409,'项目负责人不能被移除')
  db.transaction(()=>{
   removeProjectMember(db,p.id,actor(req),userId)
   app.audit(req,'project_remove_member',p.id,{userId})
  })()
  return {removed:true}
 })
 route('POST','/api/v1/projects/:projectId/tasks',req=>{
  const p=project(pid(req),actor(req),true),input=TaskInput.parse(req.body),id=randomUUID(),now=Date.now()
  if(input.clientRequestId){
   const existing=db.prepare('SELECT task_id AS id FROM project_task_requests WHERE project_id=? AND actor_id=? AND request_key=?').get(p.id,actor(req),input.clientRequestId) as {id:string}|undefined
   if(existing)return existing
  }
  member(p,input.assigneeId)
  if((db.prepare('SELECT count(*) AS n FROM project_tasks WHERE project_id=?').get(p.id) as {n:number}).n>=500)throw new ProjectError(409,'项目工作项已达到上限')
  db.transaction(()=>{
   if(input.sourceMessageId)conversation.assertMessage(p,input.sourceMessageId)
   db.prepare(`INSERT INTO project_tasks(id,project_id,title,description,acceptance,assignee_id,created_by,updated_by,created_at,updated_at,source_message_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id,p.id,input.title,input.description,input.acceptance,input.assigneeId,actor(req),actor(req),now,now,input.sourceMessageId??null)
   if(input.clientRequestId)db.prepare('INSERT INTO project_task_requests VALUES (?,?,?,?)').run(p.id,actor(req),input.clientRequestId,id)
   if(input.sourceMessageId)conversation.postReference(p,input.sourceMessageId,'已创建工作项',{kind:'task',id,title:input.title})
   event(p,actor(req),'task_created',id)
  })()
  return {id}
 })
 route('PATCH','/api/v1/projects/:projectId/tasks/:taskId',req=>{
  const p=project(pid(req),actor(req),true),{taskId}=req.params as {taskId:string},input=TaskPatch.parse(req.body)
  if(input.status==='accepted'&&p.role!=='admin')throw new ProjectError(403,'请由项目管理员验收工作项')
  if(input.assigneeId!==undefined)member(p,input.assigneeId)
  const {expectedRevision,...changes}=input
  const columns:Record<string,string>={title:'title',description:'description',acceptance:'acceptance',assigneeId:'assignee_id',status:'status',reviewNote:'review_note'}
  const entries=Object.entries(changes)
  db.transaction(()=>{
   const before=db.prepare('SELECT status,revision FROM project_tasks WHERE project_id=? AND id=?')
    .get(p.id,taskId) as {status:string;revision:number}|undefined
   if(!before||before.revision!==expectedRevision)throw new ProjectError(409,'工作项已变更，请刷新后重试')
   protectChange(services,p,taskId,actor(req),input)
   const returning=(before.status==='review'||before.status==='accepted')&&(input.status==='pending'||input.status==='blocked')
   if(returning&&p.role!=='admin')throw new ProjectError(403,'请由项目管理员退回工作项')
   if(returning&&!input.reviewNote)throw new ProjectError(400,'请填写退回原因')
   if(input.reviewNote!==undefined&&!returning&&input.status!=='accepted')throw new ProjectError(400,'验收说明只能随确认验收或退回保存')
   const result=db.prepare(`UPDATE project_tasks SET ${entries.map(([k])=>`${columns[k]}=?`).concat(['revision=revision+1','updated_at=?','updated_by=?']).join(',')}
    WHERE id=? AND project_id=? AND revision=?`).run(...entries.map(([,v])=>v),Date.now(),actor(req),taskId,p.id,expectedRevision)
   if(!result.changes)throw new ProjectError(409,'工作项已变更，请刷新后重试')
   const source=db.prepare('SELECT title,source_message_id AS id FROM project_tasks WHERE project_id=? AND id=?')
    .get(p.id,taskId) as {title:string;id:string|null}
   const labels={pending:'工作项已移回待开始',in_progress:'工作项正在进行',blocked:'工作项需要处理',review:'工作项待验收',accepted:'工作项已验收'}
   if(source.id&&input.status){
    const label=returning?'工作项已退回':labels[input.status]
    conversation.postReference(p,source.id,input.reviewNote?label+'\n'+input.reviewNote:label,{kind:'task',id:taskId,title:source.title})
   }
   event(p,actor(req),'task_updated',taskId)
  }).immediate()
  return {updated:true,...db.prepare('SELECT id,revision,status,assignee_id AS assigneeId FROM project_tasks WHERE id=? AND project_id=?').get(taskId,p.id) as object}
 })
 route('POST','/api/v1/projects/:projectId/tasks/:taskId/claim',req=>{
  const p=project(pid(req),actor(req),true),{taskId}=req.params as {taskId:string}
  const input=claimSchema.parse(req.body)
  db.transaction(()=>{
   if(reserveExecution(services,p,taskId,actor(req),input)==='replay')return
   const result=db.prepare("UPDATE project_tasks SET assignee_id=?,status='in_progress',revision=revision+1,updated_by=?,updated_at=? WHERE id=? AND project_id=? AND revision=? AND status!='accepted'")
    .run(actor(req),actor(req),Date.now(),taskId,p.id,input.expectedRevision)
   if(!result.changes)throw new ProjectError(409,'工作项已被更新或已验收，请刷新后接手')
   postTaskProgress(services,p,taskId,'工作项已接手')
   event(p,actor(req),'task_claimed',taskId)
  }).immediate()
  return snapshot(project(p.id,actor(req)),actor(req))
 })
 route('POST','/api/v1/projects/:projectId/decisions',req=>{
  const p=project(pid(req),actor(req),true),input=DecisionInput.parse(req.body),id=randomUUID(),now=Date.now()
  return db.transaction(()=>{
   if(input.clientRequestId){
    const existing=db.prepare('SELECT decision_id AS id FROM project_decision_requests WHERE project_id=? AND actor_id=? AND request_key=?')
     .get(p.id,actor(req),input.clientRequestId) as {id:string}|undefined
    if(existing)return existing
   }
   if(input.sourceTaskId&&!assignmentVisible(services,p,input.sourceTaskId))throw new ProjectError(400,'决策来源工作项不属于当前项目')
   if(input.sourceDocumentId&&!db.prepare('SELECT 1 FROM documents WHERE id=? AND scope_id=? AND sensitivity<=(SELECT clearance FROM users WHERE id=?)').get(input.sourceDocumentId,p.scopeId,actor(req)))throw new ProjectError(400,'决策来源文档不可访问')
   if((db.prepare('SELECT count(*) AS n FROM project_decisions WHERE project_id=?').get(p.id) as {n:number}).n>=500)throw new ProjectError(409,'项目决策已达到上限')
   if(input.sourceMessageId)conversation.assertMessage(p,input.sourceMessageId)
   db.prepare(`INSERT INTO project_decisions(id,project_id,content,rationale,source_task_id,source_document_id,created_by,created_at,updated_at,source_message_id) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id,p.id,input.content,input.rationale,input.sourceTaskId,input.sourceDocumentId,actor(req),now,now,input.sourceMessageId??null)
   if(input.clientRequestId)db.prepare('INSERT INTO project_decision_requests VALUES (?,?,?,?)').run(p.id,actor(req),input.clientRequestId,id)
   if(input.sourceMessageId)conversation.postReference(p,input.sourceMessageId,'已提出项目决定',{kind:'decision',id,title:input.content})
   event(p,actor(req),'decision_proposed',id)
   return {id}
  }).immediate()
 })
 route('POST','/api/v1/projects/:projectId/runs',req=>{
  const p=project(pid(req),actor(req),true)
  const input=z.object({runId:z.string().uuid(),taskId:z.string().uuid(),sessionId:z.string().uuid(),status:z.enum(['running','completed','failed','cancelled']),
   modelId:z.string().max(500).optional(),expertName:z.string().max(256).optional(),expertVersion:z.string().max(128).optional(),summary:z.string().max(12000).default('')}).strict().parse(req.body)
  db.transaction(()=>{
   const existing=db.prepare('SELECT project_id AS projectId,actor_id AS actorId,session_id AS sessionId,task_id AS taskId,status FROM project_runs WHERE id=?').get(input.runId) as {projectId:string;actorId:string;sessionId:string;taskId:string;status:string}|undefined
   if(existing){
    if(existing.projectId!==p.id||existing.actorId!==actor(req)||existing.sessionId!==input.sessionId||existing.taskId!==input.taskId)throw new ProjectError(409,'运行记录身份不匹配')
    if(existing.status!=='running'||input.status==='running')return
    if(!assignmentVisible(services,p,input.taskId))throw new ProjectError(404,'任务或来源已不可用')
    db.prepare('UPDATE project_runs SET status=?,summary=?,updated_at=? WHERE id=?').run(input.status,publicExecutionReport(input.summary),Date.now(),input.runId)
    db.prepare('DELETE FROM project_execution_claims WHERE project_id=? AND task_id=? AND run_id=?').run(p.id,input.taskId,input.runId)
    // A late result from a previous owner cannot overwrite a newly claimed or accepted task.
    const result=db.prepare(`UPDATE project_tasks SET status=?,revision=revision+1,updated_at=?,updated_by=? WHERE id=? AND project_id=? AND assignee_id=? AND status='in_progress'
     AND revision=(SELECT task_revision FROM project_runs WHERE id=?)`).run(input.status==='completed'?'review':'blocked',Date.now(),actor(req),input.taskId,p.id,actor(req),input.runId)
    if(result.changes){
     const completed=assignmentFields(db,p.id,input.taskId).assignmentId?'执行完成，请提交具体成果送审。':'工作项待验收'
     const text={completed,failed:'执行失败，请核对执行记录后重试。',cancelled:'执行已取消，如需继续请重新启动。'}
     postTaskProgress(services,p,input.taskId,text[input.status])
    }
   } else {
    if(input.status!=='running')throw new ProjectError(409,'运行尚未登记，请重试同步')
    const task=db.prepare("SELECT revision FROM project_tasks WHERE id=? AND project_id=? AND assignee_id=? AND status IN ('in_progress','review','blocked')").get(input.taskId,p.id,actor(req)) as {revision:number}|undefined
    if(!task)throw new ProjectError(409,'工作项已移交或状态改变，请刷新后执行')
    const fileCount=admitExecution(services,p,actor(req),input)
    // Every admitted execution owns a new task revision, including a follow-up
    // by the same person. An older turn can finish after a replacement starts.
    db.prepare("UPDATE project_tasks SET status='in_progress',revision=revision+1,updated_at=?,updated_by=? WHERE id=?").run(Date.now(),actor(req),input.taskId)
    db.prepare(`INSERT INTO project_runs(id,project_id,task_id,actor_id,session_id,status,task_revision,model_id,expert_name,expert_version,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.runId,p.id,input.taskId,actor(req),input.sessionId,'running',task.revision+1,input.modelId??null,input.expertName??null,input.expertVersion??null,Date.now(),Date.now())
    postTaskProgress(services,p,input.taskId,fileCount?`正在执行，已接收 ${fileCount} 份群附件。`:'正在执行。')
   }
   event(p,actor(req),'run_updated',input.runId)
  }).immediate()
  return {recorded:true}
 })
 route('PATCH','/api/v1/projects/:projectId/decisions/:decisionId',req=>{
  const p=project(pid(req),actor(req),true,true),{decisionId}=req.params as {decisionId:string}
  const input=z.object({expectedRevision:Revision,status:z.enum(['active','retired']).optional(),content:z.string().trim().min(1).max(8000).optional(),rationale:z.string().max(8000).optional(),supersedesId:z.string().optional(),supersedesRevision:Revision.optional()}).strict().refine(v=>v.status!==undefined||v.content!==undefined||v.rationale!==undefined).parse(req.body)
  db.transaction(()=>{
   const current=db.prepare('SELECT * FROM project_decisions WHERE id=? AND project_id=?').get(decisionId,p.id) as {revision:number;content:string;rationale:string;status:string;confirmed_by:string|null;supersedes_id:string|null;source_message_id:string|null}|undefined
   if(!current||current.revision!==input.expectedRevision||current.status==='superseded')throw new ProjectError(409,'决策已变更，请刷新后重试')
   if(input.supersedesId){
    if(input.status!=='active'||input.supersedesId===decisionId||!input.supersedesRevision)throw new ProjectError(400,'请提供被替代决策的当前版本')
    const previous=db.prepare("UPDATE project_decisions SET status='superseded',revision=revision+1,updated_at=? WHERE id=? AND project_id=? AND status='active' AND revision=?")
     .run(Date.now(),input.supersedesId,p.id,input.supersedesRevision)
    if(!previous.changes)throw new ProjectError(409,'被替代决策已变更')
   }
   db.prepare('INSERT INTO project_decision_history VALUES (?,?,?,?,?,?,?,?,?)').run(randomUUID(),p.id,decisionId,current.revision,current.content,current.rationale,current.status,actor(req),Date.now())
   const result=db.prepare(`UPDATE project_decisions SET content=?,rationale=?,status=?,confirmed_by=?,supersedes_id=?,revision=revision+1,updated_at=? WHERE id=? AND project_id=? AND revision=?`)
    .run(input.content??current.content,input.rationale??current.rationale,input.status??current.status,input.status==='active'?actor(req):current.confirmed_by,input.supersedesId??current.supersedes_id,Date.now(),decisionId,p.id,input.expectedRevision)
   if(!result.changes)throw new ProjectError(409,'决策已变更，请刷新后重试')
   if((input.status??current.status)==='active'){
    conversation.automaticMemory.supersede(p.id,current.source_message_id,input.content??current.content)
   }
   if(current.source_message_id)conversation.postReference(p,current.source_message_id,
    input.status==='active'?'已确认项目决定':input.status==='retired'?'已撤回项目决定':'已更新项目决定',
    {kind:'decision',id:decisionId,title:input.content??current.content})
   event(p,actor(req),'decision_updated',decisionId)
  })()
  return {updated:true}
 })
 route('POST','/api/v1/projects/:projectId/assets',async req=>{
  const userId=actor(req),p=project(pid(req),userId,true),data=await req.file()
  if(!data)throw new ProjectError(400,'请选择文件')
  const name=data.filename,sourceType=projectSourceType(name)
  if(!sourceType){data.file.resume();throw new ProjectError(415,'不支持此文件类型')}
  const buf=await data.toBuffer()
  if(data.file.truncated)throw new ProjectError(413,'文件超出上传限制')
  const fields=data.fields as Record<string,{value?:string}>
  const family=fields.familyId?.value,expectedVersion=fields.expectedVersion?.value
  const {sourceMessageId,clientRequestId}=z.object({sourceMessageId:SourceMessageId,clientRequestId:AssetRequestKey})
   .parse({sourceMessageId:fields.sourceMessageId?.value,clientRequestId:fields.clientRequestId?.value})
  const hash=createHash('sha256').update(buf).digest('hex')
  const requestHash=createHash('sha256').update(JSON.stringify([name,hash,family??null,expectedVersion??null,sourceMessageId??null])).digest('hex')
  const receipt=()=>{
   if(!clientRequestId)return
   const result=db.prepare(`SELECT r.request_hash AS requestHash,d.id AS docId,d.family_id AS familyId,d.status
    FROM project_asset_requests r JOIN documents d ON d.id=r.document_id WHERE r.project_id=? AND r.actor_id=? AND r.request_key=?`)
    .get(p.id,userId,clientRequestId) as {requestHash:string;docId:string;familyId:string;status:string}|undefined
   if(!result)return
   if(result.requestHash!==requestHash)throw new ProjectError(409,'该文件发布请求已使用，请保留原文件和版本或重新发布')
   return {docId:result.docId,familyId:result.familyId,status:result.status}
  }
  project(p.id,userId,true)
  const existing=receipt()
  if(existing)return existing
  // Legacy clients used the same public output upload for private review and
  // publication. Only old receipts may be replayed against an assigned task.
  const guardTaskOutput=()=>{
   if(sourceMessageId && clientRequestId?.startsWith('output:') &&
    db.prepare('SELECT 1 FROM project_tasks WHERE project_id=? AND source_message_id=? LIMIT 1').get(p.id,sourceMessageId)){
    throw new ProjectError(409,'请升级桌面端，从任务详情送审成果，审核通过后再发布')
   }
  }
  guardTaskOutput()
  const capability=await sourceCapabilityError(sourceType,app.deps,buf.length,true)
  if(capability)throw new ProjectError(503,capability)
  const report=await scanDocument(buf,sourceType,cfg)
  if(report.status!=='passed')throw new ProjectError(422,'文档技术扫描未通过')
  project(p.id,userId,true)
  const storageKey=await storage.put(buf,name.split('.').pop()??'txt','published/documents')
  const docId=randomUUID(),now=Date.now()
  let committed=false
  try {
   return db.transaction(()=>{
    project(p.id,userId,true)
    const concurrent=receipt()
    if(concurrent)return concurrent
    guardTaskOutput()
    if(sourceMessageId)conversation.assertMessage(p,sourceMessageId)
    let familyId=family,version=1,supersedes:string|null=null
    if(familyId){
     const f=db.prepare("SELECT 1 FROM document_families WHERE id=? AND scope_id=? AND state='active'").get(familyId,p.scopeId)
     const latest=db.prepare('SELECT id,version FROM documents WHERE family_id=? ORDER BY version DESC LIMIT 1').get(familyId) as {id:string;version:number}|undefined
     if(!f||!latest||String(latest.version)!==expectedVersion)throw new ProjectError(409,'资料版本已变化，请刷新后重试')
     version=latest.version+1;supersedes=latest.id
    } else familyId=createDocumentFamily(db,{scopeId:p.scopeId,title:name,ownerId:userId,now})
    db.prepare(`INSERT INTO documents(id,scope_id,title,source_type,storage_key,content_hash,byte_size,owner_id,family_id,version,supersedes_id,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(docId,p.scopeId,name,sourceType,storageKey,hash,buf.length,userId,familyId,version,supersedes,now,now)
    if(clientRequestId)db.prepare('INSERT INTO project_asset_requests VALUES (?,?,?,?,?)').run(p.id,userId,clientRequestId,requestHash,docId)
    enqueueIngest(db,docId);event(p,userId,'asset_published',docId)
    if(sourceMessageId)conversation.postReference(p,sourceMessageId,'已发布项目文档',{kind:'document',id:docId,title:name})
    app.audit(req,'project_asset_publish',docId,{projectId:p.id,version})
    return {docId,familyId,status:'pending'}
   }).immediate()
  } finally {
   committed=!!db.prepare('SELECT 1 FROM documents WHERE id=? AND storage_key=?').get(docId,storageKey)
   if(!committed)await storage.delete(storageKey)
  }
 })
 route('POST','/api/v1/projects/:projectId/ask',async req=>{
  const cfg=app.deps.cfg
  const p=project(pid(req),actor(req)),input=z.object({question:z.string().trim().min(1).max(8000),contextOnly:z.boolean().default(false)}).strict().parse(req.body)
  const audience=projectAudienceClearance(db,p.id),visibility=projectConversationVisibility(db,p,audience)
  const state=snapshot(p,actor(req))
  const chunks:RetrievedChunk[]=[]
  const add=(id:string,title:string,text:string,kind:string)=>chunks.push({chunkId:id,docId:id,docTitle:title,text,score:1,scopeKind:'team',modality:'text',sourceType:kind,
   citation:{page:null,heading:title,startMs:null,endMs:null,openUrl:`/api/v1/projects/${p.id}`},owner:null,stale:false,updatedAt:p.updatedAt})
  add(p.id,p.name,`项目目标：${p.goal||'尚未填写'}。当前项目版本：${p.revision}；更新时间：${new Date(p.updatedAt).toISOString()}。`,'project')
  const labels:Record<string,string>={pending:'待开始',in_progress:'进行中',blocked:'阻塞',review:'待验收',accepted:'已验收'}
  for(const t of state.tasks)
   add(t.id,t.title,`工作项：${t.title}；状态：${labels[t.status]}；负责人：${t.assigneeName??'未分配'}。${t.description}\n验收要求：${t.acceptance||'尚未填写'}`,'project_task')
  for(const d of state.decisions)if(d.status==='active')
   add(d.id,'已确认决策',`${d.content}\n理由：${d.rationale}`,'project_decision')
  for(const run of state.runs)
   if(run.summary)add(run.id,'工作执行记录',`历史执行记录，时间：${new Date(run.updatedAt).toISOString()}；工作项 ${run.taskId} 的本轮状态：${run.status}。本轮结果：${run.summary}。这是执行者的报告，运行完成不代表验收通过；当前进展以最新工作项为准，当前结论以已确认决策为准。`,'project_run')
  const settings=readProjectSettings(db,p.id),gatewayRevision=gatewaySettings(db).revision
  if(!input.contextOnly&&settings.modelId&&!resolveChatConfig(db,cfg,settings.modelId).configured)
   throw new ProjectError(503,'所选项目模型已不可用，请联系项目管理员更新设置')
  const retrieved=await app.deps.retriever.retrieve(actor(req),{query:input.question,scopeIds:projectKnowledgeScopes(db,p),
   maximumClearance:audience,limit:8,tokenBudget:5000})
  const assertCurrent=()=>{
   const current=project(p.id,actor(req))
   if(current.revision!==p.revision||gatewaySettings(db).revision!==gatewayRevision)
    throw new ProjectError(409,'项目在问答期间已更新，请刷新后重试')
   const currentAudience=projectAudienceClearance(db,p.id)
   if(projectConversationVisibility(db,p,currentAudience)!==visibility)
    throw new ProjectError(409,'项目公开知识范围已改变，请重新查询')
   const access=loadAccessContext(db,actor(req))
   access.clearance=Math.min(access.clearance,currentAudience)
   access.scopeIds=access.scopeIds.filter(id=>canUseProjectKnowledgeScope(db,p,id))
   if(retrieved.chunks.some(chunk=>!canAccessDocument(db,access,chunk.docId)||!documentIsCurrent(db,chunk.docId)))
    throw new ProjectError(409,'引用资料的权限或有效版本已改变，请重新查询')
  }
  assertCurrent()
  chunks.push(...retrieved.chunks)
  // Bound generation, while the snapshot endpoint still exposes the full board.
  const candidates=[...chunks.filter(c=>c.sourceType==='project').slice(0,1),...retrieved.chunks,...chunks.filter(c=>c.sourceType==='project_decision'),...chunks.filter(c=>c.sourceType==='project_task'),...chunks.filter(c=>c.sourceType==='project_run')]
  let budget=32000
  const selected=candidates.slice(0,80).filter(chunk=>{if(budget<=0)return false;chunk.text=chunk.text.slice(0,Math.min(4000,budget));budget-=chunk.text.length;return true})
  const evidence=evidenceFromChunks(selected)
  const draft=input.contextOnly?null:await usageContext.run({db,cfg,source:'project_conversation',userId:actor(req)},()=>
   generateAnswerDraft(db,cfg,input.question,fallbackPlan(input.question,'fast'),evidence,undefined,undefined,settings.modelId))
  assertCurrent()
  let answer='',verification='extractive_fallback'
  if(draft&&!draft.insufficient&&draft.claims.length&&(await usageContext.run({db,cfg,source:'project_conversation',userId:actor(req)},()=>
   verifyClaims(db,cfg,input.question,[input.question],draft.claims,evidence,undefined,settings.modelId))).valid){
   answer=renderClaims(draft.claims);verification='supported'
  } else answer=evidence.map(e=>`- ${e.text} [${e.citationId}]`).join('\n')
  assertCurrent()
  const gaps:string[]=[]
  if(!p.goal)gaps.push('项目目标尚未填写')
  if(!state.tasks.length)gaps.push('尚无已记录的工作项')
  if(!state.decisions.some(d=>d.status==='active'))gaps.push('尚无已确认决策')
  if((state.assets as Array<{status:string}>).some(a=>a.status!=='ready'))gaps.push('部分资料尚未完成索引；不会当作已读取依据')
  if(!retrieved.chunks.length)gaps.push('未检索到与问题匹配的项目文档；以下为已记录的项目事实，可能未完整回答问题')
  if(candidates.length>selected.length)gaps.push('项目记录较多，本次仅提供部分记录，请缩小问题或打开完整工作项查看')
  return {answer,verification,insufficient:verification!=='supported',projectRevision:p.revision,updatedAt:p.updatedAt,gaps,
   citations:evidence.map((e,i)=>({id:e.citationId,title:e.title,quote:e.text,resourceId:selected[i].docId,kind:selected[i].sourceType,openUrl:selected[i].citation.openUrl}))}
 })
}
