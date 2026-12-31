import { createHash, randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { z } from 'zod'
import { createDocumentFamily } from '../dao/documents.js'
import { sourceCapabilityError } from '../kb/ingest/capabilities.js'
import { enqueueIngest } from '../kb/ingest/worker.js'
import { scanDocument } from '../security/content-scanner.js'
import { chatFileInput } from './conversation-files.js'
import { projectAudienceClearance } from './conversation-settings.js'
import { ProjectError, projectSourceType, type Project, type ProjectServices } from './services.js'

const uuid = z.string().uuid()
const revision = z.number().int().positive()
const promotion = z.object({
  messageId: uuid, revision, clientRequestId: uuid, name: chatFileInput.shape.name.optional()
}).strict()
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

type DocumentRef = {docId:string;familyId:string;version:number;status:string;removed?:boolean}

export function promotedDocument(s: ProjectServices, p: Project, fileId: string, user: string): DocumentRef | null | undefined {
  const row = s.db.prepare(`SELECT d.id AS docId, d.family_id AS familyId,d.version,d.status,f.state,d.sensitivity>u.clearance AS hidden
    FROM project_chat_promotions c JOIN documents d ON d.id=c.document_id JOIN document_families f ON f.id=c.family_id
    JOIN users u ON u.id=? WHERE c.project_id=? AND c.file_id=? AND d.scope_id=?`)
    .get(user,p.id,fileId,p.scopeId) as (DocumentRef & {state:string;hidden:number}) | undefined
  if (!row) return
  if (row.hidden) return null
  const {docId,familyId,version,status,state}=row
  return {docId,familyId,version,status,...((status==='archived'||state!=='active') && {removed:true})}
}

// Snapshot rows represent the latest version. Carry the origin through family updates,
// but never expose a link to a withdrawn or otherwise inaccessible message.
export function projectAssetOrigins(s: ProjectServices,p:Project,user:string) {
  const role=s.project(p.id,user).role
  const audience=projectAudienceClearance(s.db,p.id)
  const origins=new Map<string,{fileId:string;messageId:string;revision:number}>()
  const rows=s.db.prepare(`SELECT c.file_id AS fileId,c.message_id AS messageId,c.revision,c.family_id AS familyId,
    m.message_guards_json AS messageGuards,m.document_guards_json AS guards,m.withdrawn_at AS withdrawnAt
    FROM project_chat_promotions c JOIN project_chat_messages m ON m.id=c.message_id AND m.project_id=c.project_id
    JOIN project_chat_files f ON f.id=c.file_id AND f.message_id=m.id
    WHERE c.project_id=? AND m.withdrawn_at IS NULL`).iterate(p.id) as Iterable<{
      fileId:string;messageId:string;revision:number;familyId:string;messageGuards:string;guards:string;withdrawnAt:null
    }>
  for(const row of rows) {
    if(s.conversation.messageVisible(p,audience,row)) origins.set(row.familyId,{fileId:row.fileId,messageId:row.messageId,revision:row.revision})
  }
  return <T extends {status:string;familyId:string;ownerId:string|null}>(row:T) => {
    const {ownerId,...asset}=row
    const canReindex=s.app.deps.cfg.projectChatFilePromotion && row.status==='failed' &&
      (role==='admin'||role==='collaborator'&&ownerId===user)
    return {...asset,chatSource:origins.get(row.familyId),...(canReindex&&{canReindex})}
  }
}

export function registerChatPromotion(s: ProjectServices) {
  const {db,app}=s
  const {cfg,storage}=app.deps
  const base='/api/v1/projects/:projectId'
  s.route('POST',base+'/chat-files/:fileId/promote',async req=>{
    const actor=s.actor(req),projectId=s.pid(req)
    const {fileId}=z.object({fileId:uuid}).parse(req.params)
    const input=promotion.parse(req.body)
    const {messageId,revision,clientRequestId}=input
    const requestHash=hash(JSON.stringify(['chat-file',fileId,messageId,revision,input.name??null]))
    const check=()=>{
      const p=s.project(projectId,actor,true)
      if(!cfg.projectChatFilePromotion) throw new ProjectError(409,'群文件转存已停用')
      const message=s.conversation.assertMessage(p,messageId)
      if(message.authorKind!=='human'||message.authorId!==actor) throw new ProjectError(403,'仅原发送人可转存群文件')
      if(message.revision!==revision) throw new ProjectError(409,'来源消息已更改，请刷新后重试')
      const file=db.prepare('SELECT name,length(data) AS size FROM project_chat_files WHERE message_id=? AND id=?')
        .get(messageId,fileId) as {name:string;size:number}|undefined
      if(!file) throw new ProjectError(404,'群文件不存在或已不可见')
      const receipt=db.prepare('SELECT request_hash AS hash,document_id AS id FROM project_asset_requests WHERE project_id=? AND actor_id=? AND request_key=?')
        .get(p.id,actor,clientRequestId) as {hash:string;id:string}|undefined
      const existing=promotedDocument(s,p,fileId,actor)
      if(receipt&&(receipt.hash!==requestHash||receipt.id!==existing?.docId||existing.removed)) {
        throw new ProjectError(409,'请求已使用或目标文档已移除，请刷新后重新确认')
      }
      const record=(docId:string)=>db.prepare('INSERT INTO project_asset_requests VALUES (?,?,?,?,?)')
        .run(p.id,actor,clientRequestId,requestHash,docId)
      if(existing&&!existing.removed){
        if(!receipt)record(existing.docId)
        return {result:{...existing,reused:true}} as const
      }
      if(existing===null)
        throw new ProjectError(403,'已转存文档不可见')
      const name=input.name??file.name
      if(extname(name).toLowerCase()!==extname(file.name).toLowerCase())throw new ProjectError(400,'请保留原文件扩展名')
      if(file.size>cfg.maxUploadBytes)throw new ProjectError(413,'文件超出上传限制')
      if(db.prepare(`SELECT 1 FROM documents d JOIN document_families f ON f.id=d.family_id
        WHERE d.scope_id=? AND d.status!='archived' AND f.state='active' AND d.title=? COLLATE NOCASE`).get(p.scopeId,name))
        throw new ProjectError(409,'已有同名项目文档，请改名后另存')
      return {p,name,record} as const
    }
    const initial=db.transaction(check).immediate()
    if(initial.result)return initial.result
    const bytes=s.conversation.readFile(initial.p,fileId)
    const sourceType=projectSourceType(initial.name)
    if(!sourceType)throw new ProjectError(415,'不支持此文件类型')
    const capability=await sourceCapabilityError(sourceType,app.deps,bytes.length,true)
    if(capability)throw new ProjectError(503,capability)
    if((await scanDocument(bytes,sourceType,cfg)).status!=='passed')throw new ProjectError(422,'文档技术扫描未通过')
    const storageKey=await storage.put(bytes,extname(initial.name),'published/documents')
    const docId=randomUUID(),digest=hash(bytes)
    try {
      return db.transaction(()=>{
        const verified=check()
        if(verified.result)return verified.result
        const {p,name,record}=verified
        const now=Date.now(),familyId=createDocumentFamily(db,{scopeId:p.scopeId,title:name,ownerId:actor,now})
        db.prepare(`INSERT INTO documents(id,scope_id,title,source_type,storage_key,content_hash,byte_size,owner_id,family_id,version,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,1,?,?)`).run(docId,p.scopeId,name,sourceType,storageKey,digest,bytes.length,actor,familyId,now,now)
        db.prepare(`INSERT INTO project_chat_promotions(project_id,file_id,message_id,revision,actor_id,document_id,family_id,created_at)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(project_id,file_id) DO UPDATE SET revision=excluded.revision,
          document_id=excluded.document_id,family_id=excluded.family_id,created_at=excluded.created_at`)
          .run(p.id,fileId,messageId,revision,actor,docId,familyId,now)
        record(docId)
        enqueueIngest(db,docId)
        s.event(p,actor,'asset_promoted',docId)
        app.audit(req,'project_asset_publish',docId,{projectId:p.id,source:'chat',fileId,revision,version:1})
        return {docId,familyId,version:1,status:'pending',reused:false}
      }).immediate()
    } finally {
      if(!db.prepare('SELECT 1 FROM documents WHERE id=? AND storage_key=?').get(docId,storageKey))await storage.delete(storageKey)
    }
  })

  s.route('POST',base+'/assets/:docId/reindex',async req=>{
    const actor=s.actor(req)
    const {docId}=z.object({docId:uuid}).parse(req.params)
    const {version}=z.object({version:revision}).strict().parse(req.body)
    const check=()=>{
      const p=s.project(s.pid(req),actor,true)
      const doc=db.prepare(`SELECT d.source_type AS type,d.byte_size AS size,d.version,d.owner_id AS owner,d.status
        FROM documents d JOIN document_families f ON d.family_id=f.id JOIN users u ON u.id=?
        WHERE d.id=? AND d.scope_id=? AND f.state='active' AND d.sensitivity<=u.clearance
        AND NOT EXISTS (SELECT 1 FROM documents x WHERE x.family_id=f.id AND x.status!='archived' AND x.version>d.version)`)
        .get(actor,docId,p.scopeId) as {type:string;size:number;version:number;owner:string;status:string}|undefined
      if(!doc||doc.status==='archived')throw new ProjectError(404,'项目文档已移除或不可见')
      if(actor!==doc.owner&&p.role!=='admin')throw new ProjectError(403,'仅提交人或项目管理员可重试索引')
      if(!cfg.projectChatFilePromotion||doc.version!==version||doc.status!=='failed')throw new ProjectError(409,'当前版本无法重试，请刷新项目文件')
      return {p,doc}
    }
    const {doc}=check()
    const error=await sourceCapabilityError(doc.type,app.deps,doc.size,true)
    if(error)throw new ProjectError(503,error)
    return db.transaction(()=>{
      const {p}=check()
      enqueueIngest(db,docId)
      s.event(p,actor,'asset_reindex',docId)
      app.audit(req,'doc_reindex',docId,{projectId:p.id,version})
      return {docId,status:'pending'}
    }).immediate()
  })
}
