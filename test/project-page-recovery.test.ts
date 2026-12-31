import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openDb, type DB } from '../src/db/index.js'
import { cleanPages, pageJournal, recoverPages } from '../src/projects/conversation-page-store.js'
import { analyzeFiles, type BoundRequest } from '../src/projects/conversation-analysis.js'
import { presentation } from './fixtures/project-presentation.js'
import { testConfig } from '../src/config.js'
import type { Deps } from '../src/types.js'

let db: DB, dir: string
const cfg = testConfig()
const input = { messageId: 'm', revision: 1, fileId: 'f' }
const job = { jobId: 'j', leaseId: 'one', full: true, question: '逐页' }
const request: BoundRequest = { version:2,inputs:[input],gatewayRevision:1,policyRevision:1,capabilityRevision:'x',
  intent:'auto',coverage:'full',publicSearch:'off',joinedAt:1,role:'admin',documentMode:'text',
  allowedTransfers:[{index:0,recipient:'main',forms:['text']}] }
const count = () => db.prepare('SELECT count(*) FROM project_echo_pages').pluck().get()
const journal = (leaseId = job.leaseId) => pageJournal(db, cfg.masterKey, { ...job, leaseId }, input, () => {})
const file = () => join(tmpdir(), 'echo-page-' + db.prepare('SELECT result_id FROM project_echo_pages WHERE result_id IS NOT NULL').pluck().get())

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'echo-recovery-test-'))
  db = openDb({ path: join(dir, 'test.db') })
  db.exec(`
    INSERT INTO users(id,username,display_name,password_hash,role,status,clearance,created_at)
      VALUES('u','user','user','test','member','active',0,1);
    INSERT INTO scopes VALUES ('s','org',NULL,'测试');
    INSERT INTO projects(id,scope_id,name,owner_id,created_at,updated_at) VALUES ('p','s','test','u',1,1);
    INSERT INTO project_members VALUES ('p','u','admin',1);
    INSERT INTO project_chat_messages(id,project_id,author_id,author_name,author_kind,text,root_id,created_at)
      VALUES ('m','p','u','user','human','@echo','m',1);
    INSERT INTO project_chat_files VALUES ('f','m',0,'test.pptx','pptx',x'01');
    INSERT INTO project_echo_inputs VALUES ('m',1,'{}',1);
    INSERT INTO project_chat_jobs(id,project_id,source_message_id,triggering_user_id,root_id,target_id,
      trigger_kind,status,lease_id,lease_until,created_at,updated_at)
      VALUES ('j','p','m','u','m','echo','mention','running','one',${Date.now() + 60000},1,1);
  `)
})
afterEach(() => {
  db.exec("UPDATE project_chat_jobs SET status='cancelled'")
  cleanPages(db)
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

it('resumes only verified successful pages, rejects stale lease writes, and deletes all temporary text on completion', async () => {
  const pages = journal()
  const read = vi.fn(async () => 'SECRET_PAGE')
  expect(await pages(1, 'slide', read)).toBe('SECRET_PAGE')
  expect(await pages(2, 'slide', async () => '')).toBe('')
  const path = file()
  expect(readFileSync(path, 'utf8')).not.toContain('SECRET_PAGE')
  expect(db.serialize().includes(Buffer.from('SECRET_PAGE'))).toBe(false)
  db.exec('UPDATE project_chat_jobs SET lease_until=1')
  recoverPages(db, Date.now())
  expect(db.prepare('SELECT status FROM project_chat_jobs').pluck().get()).toBe('queued')
  db.prepare("UPDATE project_chat_jobs SET status='running', lease_id='two',lease_until=?").run(Date.now()+60000)
  await expect(pages(3, 'slide', read)).rejects.toThrow()
  expect(await journal('two')(1, 'slide', read)).toBe('SECRET_PAGE')
  expect(await journal('two')(2, 'slide', read)).toBe('SECRET_PAGE')
  expect(read).toHaveBeenCalledTimes(2)
  db.exec("UPDATE project_chat_jobs SET status='completed'")
  cleanPages(db)
  expect(count()).toBe(0)
  expect(existsSync(path)).toBe(false)
})

it.each([
  "UPDATE project_chat_messages SET revision=2",
  "DELETE FROM project_members",
  "UPDATE projects SET deleted_at=123",
  "UPDATE project_chat_jobs SET status='cancelled'",
  "DELETE FROM project_chat_files"
])('invalidates results on %s', async mutation => {
  await journal()(1, 'page', async () => 'temporary')
  const path = file()
  db.exec(mutation)
  expect(count()).toBe(0)
  cleanPages(db)
  expect(existsSync(path)).toBe(false)
})

it('uses PPT page checkpoints through analyzeFiles and rechecks permissions on a resumed hit', async () => {
  const data = await presentation().generateAsync({ type: 'nodebuffer' })
  const caption = vi.fn(async () => '截图')
  const deps = { db, cfg, vlmClient: { configured: true, caption }, ocrClient: { configured: false } } as unknown as Deps
  const analyze = (check: () => void) => analyzeFiles(deps, [input], () => ({ name: 'deck.pptx', mime: '', data }),
    new AbortController().signal, check, {...job,request})
  const first = await analyze(() => {})
  expect(first.observations.find(o=>o.page === 8)).toMatchObject({messageId:input.messageId,fileId:input.fileId,text:expect.stringContaining('58.2')})
  expect(caption).not.toHaveBeenCalled()
  expect(db.prepare("SELECT count(*) FROM project_echo_pages WHERE stage='structure'").pluck().get()).toBe(11)
  expect(db.prepare("SELECT status FROM project_echo_pages WHERE stage='structure' AND page=10").pluck().get()).toBe('blank')
  expect((await analyze(() => {})).observations).toEqual(first.observations)
  expect(caption).not.toHaveBeenCalled()
  await expect(analyze(() => { throw new Error('revoked') })).rejects.toThrow('revoked')
})

it('recovers after reopening the migrated database; abandoned pages expire within a day', async () => {
  await journal()(2, 'pdf', async () => 'part')
  const path = file()
  db.exec('UPDATE project_chat_jobs SET lease_until=1')
  db.close()
  db = openDb({ path: join(dir, 'test.db') })
  recoverPages(db, Date.now())
  expect(db.prepare('SELECT status FROM project_chat_jobs').pluck().get()).toBe('queued')
  db.prepare("UPDATE project_chat_jobs SET status='running', lease_id='new',lease_until=?").run(Date.now()+60000)
  const recognize = vi.fn(async () => 'new')
  expect(await journal('new')(2, 'pdf', recognize)).toBe('part')
  expect(recognize).not.toHaveBeenCalled()
  recoverPages(db, Date.now() + 86_400_000)
  cleanPages(db)
  expect(count()).toBe(0)
  expect(existsSync(path)).toBe(false)
})

it('drops an in-flight caption if the original lease expires before it returns', async () => {
  const save = journal()(1, 'slide', async () => {
    db.exec('UPDATE project_chat_jobs SET lease_until=1')
    return 'late'
  })
  await expect(save).rejects.toThrow()
  expect(db.prepare("SELECT 1 FROM project_echo_pages WHERE status='read'").get()).toBeUndefined()
})

it('uses the selected organization model for each full-text batch and reuses only checked temporary extracts', async () => {
  const chat = await import('../src/models/structured-chat.js')
  const ask = vi.spyOn(chat, 'callStructuredChat').mockImplementation(async (_db, _cfg, request) => {
    expect(request.projectModelId).toBe('approved')
    const { parts } = JSON.parse(request.user) as { parts: { text:string }[] }
    return { quotes: parts.map(p => p.text.slice(-50)) }
  })
  try {
    const deps = { db, cfg, vlmClient: { configured: false }, ocrClient: { configured: false } } as unknown as Deps
    const data = Buffer.from('正文'.repeat(20000) + '已至末段')
    const analyze = () => analyzeFiles(deps, [input], () => ({ name:'long.md', mime:'text/markdown',data }),
      new AbortController().signal, () => {}, { ...job, request, modelId:'approved' })
    const result = await analyze()
    const calls = ask.mock.calls.length
    expect(calls).toBeGreaterThan(2)
    expect(result.observations.at(-1)?.text).toContain('已至末段')
    expect(result.notices.join('')).toContain('批核对')
    expect((await analyze()).observations).toEqual(result.observations)
    expect(ask).toHaveBeenCalledTimes(calls)
  } finally { ask.mockRestore() }
})

it('separates V2 stages by grant, never retries ambiguous transmissions, and never overwrites V1 results', async () => {
  const old = journal()
  await old(1, 'slide', async () => 'old')
  const v2 = (revision: string) => pageJournal(db,cfg.masterKey,{...job,grantRevision:revision},input,()=>{})
  const read = vi.fn(async () => 'new')
  expect(await v2('grant-a')(1,'slide',read)).toBe('new')
  expect(await v2('grant-a')(1,'slide',read)).toBe('new')
  expect(await v2('grant-b')(1,'slide',read)).toBe('new')
  expect(read).toHaveBeenCalledTimes(2)
  expect(await old(1, 'slide', read)).toBe('old')
  const unknown = vi.fn(async () => { throw new Error('connection lost') })
  await expect(v2('grant-a')(3,'slide',unknown)).rejects.toThrow('connection lost')
  await expect(v2('grant-a')(3,'slide',unknown)).rejects.toThrow('重复发送')
  expect(unknown).toHaveBeenCalledTimes(1)
})
