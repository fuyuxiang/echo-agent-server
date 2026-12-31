import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ProjectError, type Project, type ProjectServices } from './services.js'
import { assignmentFields, assignmentVisible, assertAssignmentInputs, chatFileInputs, postTaskProgress, requireTaskChatFiles } from './assignments.js'
import { publishedDelivery, deliveryFields } from './deliveries.js'
import { projectAudienceClearance } from './conversation-settings.js'

// Reports are shared with every project member. Mask links (including their
// labels) and local absolute paths while leaving web URLs and relative code intact.
const localRoot = String.raw`(?:file:\/\/|[a-z]:[\\/]|\\\\|~\/|\/(?:Users|Volumes|home|mnt|media|workspace|tmp|private\/var|var\/folders)\/)`
const localLink = new RegExp(String.raw`!?\[[^\]\r\n]{0,512}\]\(\s*<?${localRoot}[^)\r\n]{1,4096}\)`, 'gi')
const quotedPath = new RegExp('([`\'"])' + localRoot + '[^`\'"\\r\\n]+\\1', 'gi')
const publicToken = new RegExp(String.raw`(?:https?|ftp):\/\/[^\s<>"'，。]+|(?<![\w./%:-])(${localRoot}[^\s<>"'，。；、）)\]]+)`, 'gi')

export function publicExecutionReport(summary: string) {
  return summary.replace(localLink, '【本机文件】')
    .replace(quotedPath, '$1【本机文件】$1')
    .replace(publicToken, (token,path) => path ? '【本机文件】' : token)
}

type Task = { status:string; revision:number; assigneeId:string|null }
type Grant = { id:string; deviceId:string; revision:number; expiresAt:number; actorId:string }
type Claim = { actorId:string; sessionId:string; revision:number; expiresAt:number; runId:string|null; requestHash:string|null }
type S = ProjectServices
const uuid = z.string().uuid()
const revision = z.number().int().positive()
export const claimSchema = z.object({ expectedRevision:revision, sessionId:uuid.optional(),
  grantId:uuid.optional(), deviceId:uuid.optional(), chatFileInputs:chatFileInputs.optional() }).strict()

function checkFileSelection(fields:ReturnType<typeof assignmentFields>, selected?:z.infer<typeof chatFileInputs>) {
  const actual = fields.chatFileInputs
  if (selected?.length !== actual?.length || selected?.some((file,i) => file.fileId !== actual?.[i]?.fileId
    || file.messageId !== actual?.[i]?.messageId || file.revision !== actual?.[i]?.revision)) {
    throw new ProjectError(409,'请在支持群附件的桌面端重新核对任务输入')
  }
}

function current(s:S,p:Project,id:string):Task {
  const task=s.db.prepare('SELECT status,revision,assignee_id AS assigneeId FROM project_tasks WHERE project_id=? AND id=?')
    .get(p.id,id) as Task|undefined
  if(!task || !assignmentVisible(s,p,id)) throw new ProjectError(404,'任务或来源已不可用')
  return task
}

function grant(s:S,p:Project,id:string) {
  return s.db.prepare('SELECT id,actor_id AS actorId,device_id AS deviceId,revision,expires_at AS expiresAt FROM project_execution_grants WHERE project_id=? AND task_id=? AND expires_at>?')
    .get(p.id,id,Date.now()) as Grant|undefined
}
function claim(s:S,p:Project,id:string) {
  return s.db.prepare('SELECT actor_id AS actorId,session_id AS sessionId,task_revision AS revision,expires_at AS expiresAt,run_id AS runId,request_hash AS requestHash FROM project_execution_claims WHERE project_id=? AND task_id=?')
    .get(p.id,id) as Claim|undefined
}
function assertFree(s:S,p:Project,id:string) {
  const active=claim(s,p,id)
  if(active && active.expiresAt>Date.now()) throw new ProjectError(409,'任务已由其他执行会话接手，请等待该轮结束')
}

// Check the entire chain, including reopened predecessors and changed document families.
export function assertTaskReady(s:S,p:Project,id:string, verified = new Set<string>()) {
  const pending=[id], visited=new Set<string>()
  const clearance=projectAudienceClearance(s.db,p.id)
  while(pending.length){
    const key=pending.pop()!
    if(visited.has(key) || (key!==id && verified.has(key))) continue
    visited.add(key)
    const task=current(s,p,key)
    if(key!==id){
      if(task.status!=='accepted') throw new ProjectError(409,'请等待前置任务验收')
      const doc=publishedDelivery(s.db,p.id,key)
      if(!doc) throw new ProjectError(409,'请等待前置成果明确发布到项目')
      if(!s.db.prepare(`SELECT 1 FROM documents d JOIN document_families f ON f.id=d.family_id
        WHERE d.id=? AND d.version=? AND d.scope_id=? AND d.sensitivity<=? AND d.status='ready'
        AND f.state='active' AND f.current_document_id=d.id
        AND NOT EXISTS (SELECT 1 FROM documents newer WHERE newer.family_id=d.family_id AND newer.status!='archived' AND newer.version>d.version)`)
        .get(doc.id,doc.version,p.scopeId,clearance)) throw new ProjectError(409,'前置文件尚未就绪、已更新或不可见，请核对交付版本')
    }
    assertAssignmentInputs(s,p,key)
    const fields=assignmentFields(s.db,p.id,key)
    for(const parent of fields.dependencyIds??[]){
      if(parent===id || parent===key) throw new ProjectError(409,'前置任务存在循环依赖')
      pending.push(parent)
    }
  }
  // Memoize only published ancestors within this read, never across requests.
  for(const key of visited) if(key!==id) verified.add(key)
}

export function executionFields(s:S,p:Project,id:string,actor:string,checkInputs:boolean,verified:Set<string>) {
  const request=grant(s,p,id), held=claim(s,p,id)
  let dependencyIssue:string|undefined
  if(checkInputs) {
    try { assertTaskReady(s,p,id,verified) } catch(error) {
      if(!(error instanceof ProjectError)) throw error
      dependencyIssue=error.message
    }
  }
  return {
    ...(request?.actorId===actor && {executionGrant:{id:request.id,deviceId:request.deviceId,revision:request.revision,expiresAt:request.expiresAt}}),
    ...(held && held.expiresAt>Date.now() && {
      executionBusy:true,
      ...(held.actorId===actor && {activeExecution:{actorId:actor,sessionId:held.sessionId,expiresAt:held.expiresAt,runId:held.runId??undefined}})
    }),
    ...(dependencyIssue && {dependencyIssue}),
  }
}

export function registerExecution(s:S) {
  const {actor,project,route,pid,db}=s
  route('POST','/api/v1/projects/:projectId/tasks/:taskId/chat-files/:fileId',req=>{
    const {taskId,fileId}=z.object({taskId:uuid,fileId:uuid}).parse(req.params)
    const input=z.object({sessionId:uuid,expectedRevision:revision,messageId:uuid,revision}).strict().parse(req.body)
    return db.transaction(()=>{
      const user=actor(req), p=project(pid(req),user,true)
      requireTaskChatFiles(s,taskId)
      const task=current(s,p,taskId), held=claim(s,p,taskId)
      if(task.assigneeId!==user) throw new ProjectError(403,'只有当前负责人可准备任务群附件')
      if(!held || held.actorId!==user || held.sessionId!==input.sessionId || held.runId || held.expiresAt<=Date.now()
        || task.status!=='in_progress' || task.revision!==input.expectedRevision || held.revision!==task.revision) {
        throw new ProjectError(409,'任务执行权或版本已变化，请重新接手')
      }
      assertTaskReady(s,p,taskId)
      const receipt=db.prepare(`UPDATE project_task_chat_files SET downloaded_revision=? WHERE task_id=? AND file_id=?
        AND message_id=? AND revision=? AND revoked=0 AND downloaded_revision IS NOT ?`)
        .run(task.revision,taskId,fileId,input.messageId,input.revision,task.revision)
      if(!receipt.changes) throw new ProjectError(409,'本轮群附件引用无效或已使用')
      return s.conversation.readFile(p,fileId)
    }).immediate()
  })
  const path='/api/v1/projects/:projectId/tasks/:taskId/grant'
  route('POST',path,req=>{
    const user=actor(req), p=project(pid(req),user,true)
    const {taskId}=z.object({taskId:uuid}).parse(req.params)
    const {deviceId,clientRequestId,expectedRevision,chatFileInputs:files}=z.object({
      deviceId:uuid,clientRequestId:uuid,expectedRevision:revision,chatFileInputs:chatFileInputs.optional()
    }).strict().parse(req.body)
    return db.transaction(()=>{
      const task=current(s,p,taskId)
      const fields=assignmentFields(db,p.id,taskId)
      if(task.assigneeId!==user || fields.executor!=='echo') throw new ProjectError(403,'仅负责人可授权 Echo 执行本人任务')
      if(fields.chatFileInputs) requireTaskChatFiles(s,taskId)
      checkFileSelection(fields,files)
      if(task.status!=='pending'||task.revision!==expectedRevision) throw new ProjectError(409,'只可授权当前尚未启动的任务')
      assertFree(s,p,taskId)
      const prior=grant(s,p,taskId)
      if(prior){
        if(prior.id!==clientRequestId||prior.deviceId!==deviceId||prior.actorId!==user) throw new ProjectError(409,'已有执行授权，请先取消')
        return {id:prior.id,revision:prior.revision,expiresAt:prior.expiresAt,deviceId}
      }
      if(db.prepare('SELECT 1 FROM project_execution_grants WHERE id=? AND task_id<>?').get(clientRequestId,taskId))
        throw new ProjectError(409,'本次授权请求已使用')
      if(fields.chatFileInputs && !db.prepare('INSERT OR IGNORE INTO project_task_chat_file_grants(task_id,request_id) VALUES (?,?)')
        .run(taskId,clientRequestId).changes) {
        throw new ProjectError(409,'群附件执行授权已失效，请重新核对并授权')
      }
      const expiresAt=Date.now()+24*60*60*1000
      db.prepare('DELETE FROM project_execution_grants WHERE task_id=?').run(taskId)
      db.prepare('INSERT INTO project_execution_grants(task_id,project_id,actor_id,id,device_id,revision,expires_at) VALUES (?,?,?,?,?,?,?)')
        .run(taskId,p.id,user,clientRequestId,deviceId,expectedRevision,expiresAt)
      postTaskProgress(s,p,taskId,'已授权一次，等待指定设备上线并核对任务输入。')
      s.event(p,user,'execution_authorized',taskId)
      return {id:clientRequestId,revision:expectedRevision,deviceId,expiresAt}
    }).immediate()
  })
  route('DELETE',path,req=>{
    const user=actor(req),p=project(pid(req),user,true)
    const {taskId}=z.object({taskId:uuid}).parse(req.params)
    const {grantId}=z.object({grantId:uuid}).strict().parse(req.body)
    return db.transaction(()=>{
      const result=db.prepare('DELETE FROM project_execution_grants WHERE project_id=? AND task_id=? AND actor_id=? AND id=?')
        .run(p.id,taskId,user,grantId)
      if(result.changes) {
        postTaskProgress(s,p,taskId,'已取消自动启动，可手动执行或重新授权。')
        s.event(p,user,'execution_revoked',taskId)
      }
      return {revoked:Boolean(result.changes)}
    }).immediate()
  })
  // Cursor notifications contain no task bodies, filenames, private notes or tokens.
  route('GET','/api/v1/projects/:projectId/events',req=>{
    const p=project(pid(req),actor(req))
    const {after}=z.object({after:z.coerce.number().int().nonnegative().default(0)}).parse(req.query)
    const rows=db.prepare('SELECT rowid AS cursor,id,kind,created_at AS createdAt FROM project_events WHERE project_id=? AND rowid>? ORDER BY rowid LIMIT 101')
      .all(p.id,after) as {cursor:number;id:string;kind:string;createdAt:number}[]
    const events=rows.slice(0,100)
    return {projectRevision:p.revision,events,cursor:events.at(-1)?.cursor??after,hasMore:rows.length>100,...s.conversation.readState(p,actor(req))}
  })
}

export function protectChange(s:S,p:Project,taskId:string,user:string,change:{status?:string;assigneeId?:string|null}) {
  const task=current(s,p,taskId)
  assertFree(s,p,taskId)
  const stage=deliveryFields(s.db,p.id,taskId,user).deliveryStatus
  if(stage && stage!=='returned')throw new ProjectError(409,'已有交付版本，请从成果详情审核或发布')
  const fields=assignmentFields(s.db,p.id,taskId)
  if(fields.chatFileInputs && change.assigneeId!==undefined && change.assigneeId!==task.assigneeId) {
    throw new ProjectError(409,'含群附件的任务不能转交，请由原发送者另行共享项目资料')
  }
  if(fields.assignmentId || stage){
    const pickingUp = !task.assigneeId && change.assigneeId===user &&
      Object.keys(change).every(field=>field==='assigneeId'||field==='expectedRevision')
    if(!pickingUp && task.assigneeId!==user && s.project(p.id,user,true).role!=='admin') throw new ProjectError(403,'只有负责人或管理员可以变更分工')
    if(change.assigneeId && !s.db.prepare(`SELECT 1 FROM project_members m JOIN users u ON m.user_id=u.id
      WHERE m.project_id=? AND m.user_id=? AND m.role!='viewer' AND u.status='active'`).get(p.id,change.assigneeId))
      throw new ProjectError(400,'请转交给具有编辑权限的项目成员')
    if(change.status==='accepted'||change.status==='review') throw new ProjectError(409,'请提交具体交付文件并按版本审核')
  }
  if(change.status==='in_progress'||change.status==='accepted'||change.status==='review') assertTaskReady(s,p,taskId)
}

export function reserveExecution(s:S,p:Project,id:string,user:string,input:z.infer<typeof claimSchema>) {
  const task=current(s,p,id)
  // A grant is consumed by the original claim. Match the whole validated request
  // (including device, grant and file versions) without reissuing or extending it.
  const hash=createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const held=task.revision!==input.expectedRevision && claim(s,p,id)
  const replay=held && input.sessionId && held.sessionId===input.sessionId && !held.runId && held.actorId===user
    && held.revision===task.revision && task.revision===input.expectedRevision+1 && held.expiresAt>Date.now()
    && task.status==='in_progress' && task.assigneeId===user && held.requestHash===hash
  if((task.revision!==input.expectedRevision&&!replay)||task.status==='accepted')throw new ProjectError(409,'任务已更新或完成，请刷新')
  const fields=assignmentFields(s.db,p.id,id)
  const stage=deliveryFields(s.db,p.id,id,user).deliveryStatus
  if(stage && stage!=='returned')throw new ProjectError(409,'已有成果等待审核或发布')
  if(fields.assignmentId && task.assigneeId && task.assigneeId!==user) throw new ProjectError(403,'请先由负责人转交任务')
  checkFileSelection(fields,input.chatFileInputs)
  if(fields.chatFileInputs) requireTaskChatFiles(s,id)
  if(fields.chatFileInputs && !input.sessionId) throw new ProjectError(409,'请从绑定的执行会话接手群附件任务')
  if(replay){
    assertTaskReady(s,p,id)
    return 'replay'
  }
  const request=grant(s,p,id)
  if(input.grantId||input.deviceId||request){
    if(!input.sessionId || !request || request.actorId!==user || request.id!==input.grantId || input.deviceId!==request.deviceId ||
       task.assigneeId!==user || request.revision!==task.revision || task.status!=='pending')throw new ProjectError(409,'请核对执行设备或取消上次授权')
  }
  assertFree(s,p,id)
  assertTaskReady(s,p,id)
  if(input.sessionId){
    s.db.prepare(`INSERT OR REPLACE INTO project_execution_claims(task_id,project_id,actor_id,session_id,task_revision,expires_at,request_hash)
      VALUES (?,?,?,?,?,?,?)`).run(id,p.id,user,input.sessionId,task.revision+1,Date.now()+120000,hash)
  }
}

export function admitExecution(s:S,p:Project,user:string,input:{taskId:string;sessionId:string;runId:string}) {
  const {taskId:id,sessionId,runId}=input
  const task=current(s,p,id)
  const stage=deliveryFields(s.db,p.id,id,user).deliveryStatus
  if(stage && stage!=='returned')throw new ProjectError(409,'已提交的成果需先退回再执行')
  assertTaskReady(s,p,id)
  const held=claim(s,p,id)
  if(held && (held.actorId!==user||held.revision!==task.revision||held.runId||held.sessionId!==sessionId||held.expiresAt<=Date.now()))
    throw new ProjectError(409,'本次执行权已失效或已被使用，请重新接手')
  const fields=assignmentFields(s.db,p.id,id)
  if(fields.chatFileInputs) requireTaskChatFiles(s,id)
  if(held && fields.chatFileInputs && s.db.prepare(`SELECT 1 FROM project_task_chat_files
    WHERE task_id=? AND downloaded_revision IS NOT ? LIMIT 1`).get(id,task.revision)) {
    throw new ProjectError(409,'尚未取得本轮确认的全部群附件，未启动执行')
  }
  if(!held && !fields.assignmentId)return
  if(!held && (task.status!=='in_progress'||fields.chatFileInputs)){
    // The previous owner's session may resume after a failure or an unsubmitted turn.
    // A new session still has to acquire the task explicitly.
    const previous=s.db.prepare(`SELECT session_id AS sessionId,actor_id AS actorId,task_revision AS revision
      FROM project_runs WHERE project_id=? AND task_id=? ORDER BY task_revision DESC LIMIT 1`)
      .get(p.id,id) as {sessionId:string;actorId:string;revision:number}|undefined
    if(!previous || previous.sessionId!==sessionId || previous.actorId!==user || previous.revision+1!==task.revision)
      throw new ProjectError(409,'请先接手当前分工任务')
  }
  s.db.prepare(`INSERT OR REPLACE INTO project_execution_claims(task_id,project_id,actor_id,session_id,task_revision,expires_at,run_id)
    VALUES (?,?,?,?,?,?,?)`).run(id,p.id,user,sessionId,task.revision+1,Date.now()+2*60*60*1000,runId)
  return held ? fields.chatFileInputs?.length : undefined
}
