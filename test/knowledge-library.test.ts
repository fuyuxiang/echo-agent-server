import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { openDb, type DB } from '../src/db/index.js'
import { testConfig } from '../src/config.js'
import { buildApp } from '../src/app.js'
import { createUser } from '../src/dao/users.js'
import { ensureOrgScope } from '../src/server.js'
import { createDocumentFamily, activateDocumentVersion } from '../src/dao/documents.js'
import { createEmbedder } from '../src/models/embedder.js'
import { drain, enqueueIngest } from '../src/kb/ingest/worker.js'
import { vectorSearch } from '../src/kb/retrieve/recall.js'
import { loadAccessContext } from '../src/auth/scopes.js'

let db:DB, app:FastifyInstance, directory:string, token:string, userId:string, otherId:string, scope:string
beforeEach(async()=>{
  directory=mkdtempSync(join(tmpdir(),'echo-library-'))
  db=openDb({path:':memory:'})
  scope=ensureOrgScope(db)
  const user=await createUser(db,{username:'alice',password:'library-password',clearance:1})
  const other=await createUser(db,{username:'bob',password:'library-password'})
  userId=user.id;otherId=other.id
  app=buildApp({db,cfg:testConfig({storageDir:directory}),serveWeb:false})
  const login=await app.inject({method:'POST',url:'/api/v1/auth/login',payload:{username:'alice',password:'library-password',deviceId:'library-test'}})
  token=login.json().data.accessToken
})
afterEach(async()=>{await app.close();db.close();rmSync(directory,{recursive:true,force:true})})
const get=(resource:string,params:Record<string,string|number>={})=>app.inject({method:'GET',url:'/api/v1/knowledge/library?'+new URLSearchParams({resource,...Object.fromEntries(Object.entries(params).map(([k,v])=>[k,String(v)]))}),headers:{authorization:`Bearer ${token}`}})
function skill(id:string,mandatory=false,owner=userId){
 db.prepare("INSERT INTO skill_families(id,scope_id,slug,name,description,owner_id,mandatory,created_at,updated_at) VALUES (?,?,?,?,?,?,?,1,1)").run(id,scope,id,id,'发布校验',owner,mandatory?1:0)
 db.prepare("INSERT INTO skill_versions(id,family_id,version,package_key,content_hash,package_bytes,manifest_json,signature,state,submitter_id,created_at) VALUES (?,?,'1.0.0','unused','hash',1,'{}','unused','approved',?,1)").run('v-'+id,id,owner)
 db.prepare('UPDATE skill_families SET current_version_id=? WHERE id=?').run('v-'+id,id)
}
function document(id:string,status='ready'){
 const family=createDocumentFamily(db,{scopeId:scope,title:id,ownerId:userId,now:1})
 db.prepare("INSERT INTO documents(id,family_id,scope_id,title,source_type,content_hash,status,owner_id,created_at,updated_at) VALUES (?,?,?,?,'md',?,?,?,1,1)").run(id,family,scope,id,id,status,userId)
 if(status==='ready')activateDocumentVersion(db,id,1)
}

describe('组织资源工作区分页与权限',()=>{
 it('组织经验和经验提交查询已下线',async()=>{
   expect((await get('memories')).statusCode).toBe(400)
   expect((await get('memory-submissions')).statusCode).toBe(400)
   const old=await app.inject({url:'/api/v1/memories',headers:{authorization:`Bearer ${token}`}})
   expect(old.statusCode).toBe(404)
   expect((await get('summary')).json().data).not.toHaveProperty('memories')
 })
 it('文档、Skill提交历史均可越过100条且不暴露他人提交',async()=>{
   for(let i=0;i<115;i++){
     skill(`skill-${i}`)
     db.prepare("INSERT INTO document_submissions(id,submitter_id,target_scope,title,source_type,storage_key,content_hash,state,created_at) VALUES (?,?,?,?,'md','unused','hash','pending',1)").run(`doc-sub-${i}`,userId,scope,`报告${i}`)
   }
   skill('others-skill',false,otherId)
   for(const resource of ['document-submissions','skill-submissions']){
     const response=await get(resource,{page:6});expect(response.statusCode).toBe(200)
     expect(response.json().data.total).toBe(115);expect(response.json().data.items).toHaveLength(15)
   }
 })
 it('技能安装筛选包含组织必装，并返回正确布尔状态',async()=>{
   skill('mandatory',true);skill('optional');skill('installed')
   db.prepare('INSERT INTO skill_user_preferences(user_id,skill_id,enabled,updated_at) VALUES (?,?,1,1)').run(userId,'installed')
   const installed=(await get('skills',{filter:'installed'})).json().data
   expect(installed.total).toBe(2);expect(installed.items.every((item:{enabled:boolean})=>item.enabled===true)).toBe(true)
   expect((await get('skills',{filter:'available'})).json().data.total).toBe(1)
   expect((await get('summary')).json().data).toMatchObject({skills:3,skillInstalled:2,skillMandatory:1})
 })
 it('文档统计覆盖全部分页，同时区分可检索、处理和失败状态',async()=>{
   for(let i=0;i<123;i++)document(`ready-${i}`)
   document('processing','embedding');document('failed','failed');document('archived','archived')
   expect((await get('documents')).json().data).toMatchObject({total:125,items:expect.any(Array)})
   expect((await get('documents',{filter:'processing'})).json().data).toMatchObject({total:1,items:[{id:'processing'}]})
   expect((await get('summary')).json().data).toMatchObject({documents:125,documentReady:123,documentProcessing:1})
 })
 it('关键词降级状态在列表、筛选和概览中保持一致',async()=>{
   document('keyword-only');document('semantic')
   db.prepare("UPDATE documents SET fts_status='ready',vector_status='degraded' WHERE id='keyword-only'").run()
   db.prepare("UPDATE documents SET fts_status='ready',vector_status='ready' WHERE id='semantic'").run()
   expect((await get('documents',{filter:'keywordOnly'})).json().data).toMatchObject({total:1,items:[{id:'keyword-only',ftsStatus:'ready',vectorStatus:'degraded',vectorChunkCount:0}]})
   expect((await get('summary')).json().data).toMatchObject({documentKeywordOnly:1,documentSemanticPartial:0})
 })
 it('跨批次摄取区分部分向量可用、仅关键词与重建恢复，并保留真实召回能力',async()=>{
   const cfg=testConfig({storageDir:directory}),base=createEmbedder(cfg)
   const content=Array.from({length:33},(_,i)=>`# 验收项${i+1}\n\n发布验收流程需要验证，第${i+1}项检查。`).join('\n\n')
   const key=await app.deps.storage.put(Buffer.from(content),'md','published/documents')
   document('batch-document','pending')
   db.prepare("UPDATE documents SET storage_key=? WHERE id='batch-document'").run(key)
   let batch=0
   const partial={model:base.model,dim:base.dim,semantic:base.semantic,embed:base.embed.bind(base),embedBatch:async(texts:string[])=>{
     if(++batch===2)throw new Error('第二批嵌入暂不可用')
     return base.embedBatch(texts)
   }}
   enqueueIngest(db,'batch-document');await drain({db,cfg,embedder:partial})
   expect(batch).toBe(2)
   expect((await get('documents',{filter:'semanticPartial'})).json().data).toMatchObject({total:1,items:[{
     id:'batch-document',status:'ready',ftsStatus:'ready',vectorStatus:'degraded',chunkCount:33,vectorChunkCount:32
   }]})
   expect((await get('documents',{filter:'keywordOnly'})).json().data.total).toBe(0)
   expect((await get('summary')).json().data).toMatchObject({documentReady:1,documentKeywordOnly:0,documentSemanticPartial:1})
   expect(vectorSearch(db,await base.embed('发布验收流程'),loadAccessContext(db,userId))).toHaveLength(32)

   const unavailable={...partial,embedBatch:async():Promise<number[][]>=>{throw new Error('嵌入服务暂不可用')}}
   enqueueIngest(db,'batch-document');await drain({db,cfg,embedder:unavailable})
   expect((await get('documents',{filter:'keywordOnly'})).json().data).toMatchObject({total:1,items:[{vectorChunkCount:0,chunkCount:33}]})
   expect((await get('documents',{filter:'semanticPartial'})).json().data.total).toBe(0)
   expect((await get('summary')).json().data).toMatchObject({documentReady:1,documentKeywordOnly:1,documentSemanticPartial:0})
   const retrieval=await app.inject({method:'POST',url:'/api/v1/retrieve',headers:{authorization:`Bearer ${token}`},payload:{query:'发布验收流程'}})
   expect(retrieval.statusCode).toBe(200)
   expect(retrieval.json().data.chunks.length).toBeGreaterThan(0)
   expect(retrieval.json().data.diagnostics.bm25Hits).toBeGreaterThan(0)
   expect(retrieval.json().data.diagnostics.vecHits).toBe(0)

   enqueueIngest(db,'batch-document');await drain({db,cfg,embedder:base})
   expect((await get('documents')).json().data).toMatchObject({total:1,items:[{vectorStatus:'ready',vectorChunkCount:33,chunkCount:33}]})
   for(const filter of ['keywordOnly','semanticPartial'])expect((await get('documents',{filter})).json().data.total).toBe(0)
   expect((await get('summary')).json().data).toMatchObject({documentReady:1,documentKeywordOnly:0,documentSemanticPartial:0})
   expect(vectorSearch(db,await base.embed('发布验收流程'),loadAccessContext(db,userId))).toHaveLength(33)
 })
 it('拒绝未认证请求、非法资源、超大分页和错误筛选',async()=>{
   expect((await app.inject({url:'/api/v1/knowledge/library?resource=summary'})).statusCode).toBe(401)
   for(const [resource,params] of [['invalid',{}],['skills',{size:101}],['memories',{page:0}],['documents',{filter:'mandatory'}],['skills',{q:'x'.repeat(2001)}]] as const)expect((await get(resource,params)).statusCode).toBe(400)
 })
})
