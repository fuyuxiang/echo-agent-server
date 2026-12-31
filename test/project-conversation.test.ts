import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { testConfig } from '../src/config.js'
import { openDb, type DB } from '../src/db/index.js'
import { createDocumentFamily } from '../src/dao/documents.js'
import { createUser } from '../src/dao/users.js'
import { ensureOrgScope } from '../src/server.js'
import { drain } from '../src/kb/ingest/worker.js'
import { callStructuredChat } from '../src/models/structured-chat.js'
import { lexicalOverlapScore } from '../src/models/reranker.js'
import { presentation } from './fixtures/project-presentation.js'
import { documentCapabilities, recordProbe } from '../src/models/document-capabilities.js'
import { resolveChatConfig } from '../src/models/chat-config.js'
import { createCanvas } from '@napi-rs/canvas'

vi.mock('../src/models/structured-chat.js', () => ({ callStructuredChat: vi.fn() }))

let app: FastifyInstance
let db: DB
let dir: string
let users: Record<string, string>
let tokens: Record<string, string>

function request(user: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) {
  return app.inject({ method, url, headers: { authorization: `Bearer ${tokens[user]}` }, payload: payload as never })
}
async function project(name = '交付项目') {
  return (await request('owner', 'POST', '/api/v1/projects', { name })).json().data as { id: string; scopeId: string }
}
function conversation(id: string): string { return `/api/v1/projects/${id}/conversation` }
async function invite(id: string, username: string, role = 'collaborator') {
  return request('owner', 'POST', `/api/v1/projects/${id}/members`, { username, role })
}
async function upload(user: string, projectId: string, text: string, fields: Record<string, string> = {}) {
  const boundary = 'project-conversation-test'
  const prefix = Object.entries(fields).map(([name, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join('')
  const payload = prefix + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="evidence.txt"\r\nContent-Type: text/plain\r\n\r\n${text}\r\n--${boundary}--\r\n`
  return app.inject({
    method: 'POST', url: `/api/v1/projects/${projectId}/assets`,
    headers: { authorization: `Bearer ${tokens[user]}`, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload
  })
}

beforeEach(async () => {
  vi.mocked(callStructuredChat).mockReset().mockResolvedValue(null)
  dir = mkdtempSync(join(tmpdir(), 'echo-project-conversation-'))
  db = openDb({ path: ':memory:' })
  ensureOrgScope(db)
  users = {}
  tokens = {}
  for (const username of ['owner', 'colleague', 'outsider']) {
    users[username] = (await createUser(db, { username, password: 'password-123', role: 'member' })).id
  }
  app = buildApp({ db, cfg: testConfig({ storageDir: dir, chatModel: 'test', chatKey: 'test-key', projectChatModels: ['approved-specialist'] }), serveWeb: false })
  for (const username of Object.keys(users)) {
    tokens[username] = (await app.inject({
      method: 'POST', url: '/api/v1/auth/login',
      payload: { username, password: 'password-123', deviceId: `conversation-${username}` }
    })).json().data.accessToken
  }
})
afterEach(async () => {
  await app.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('shared project conversation through authenticated routes', () => {
  it('shares chat-only files on send and checks membership, project and withdrawal on every read', async () => {
    const p = await project(), path = conversation(p.id)
    await invite(p.id, 'colleague', 'viewer')
    expect((await request('owner', 'GET', '/api/v1/projects/capabilities')).json().data.projectChatFiles).toBe(true)
    const image = { name: '截图.png', mime: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=' }
    const note = { name: '说明.txt', mime: 'text/plain', base64: Buffer.from('仅在消息里').toString('base64') }
    const draft = { clientRequestId: randomUUID(), text: '', files: [image, note] }
    expect((await request('colleague', 'POST', path, draft)).statusCode).toBe(403)
    const sent = await request('owner', 'POST', path, draft)
    expect(sent.statusCode).toBe(200)
    const message = sent.json().data
    expect(message.attachments).toEqual([])
    expect(message.files).toEqual(draft.files.map(({ name, mime, base64 }) =>
      ({ id: expect.any(String), name, mime, size: Buffer.from(base64, 'base64').length })))
    expect((await request('owner', 'POST', path, draft)).json().data).toEqual(message)
    expect((await request('owner', 'POST', path, { ...draft, files: [image] })).statusCode).toBe(409)
    expect((await request('colleague', 'GET', path)).json().data.messages).toEqual([message])
    expect((await request('owner', 'GET', '/api/v1/projects/' + p.id)).json().data.assets).toEqual([])
    const resource = '/files/' + message.files[0].id
    const response = await request('colleague', 'GET', path + resource)
    expect(response.statusCode).toBe(200)
    expect(response.headers).toMatchObject({
      'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store', 'content-disposition': 'attachment'
    })
    expect(response.rawPayload.toString('base64')).toBe(image.base64)
    expect((await request('outsider', 'GET', path + resource)).statusCode).toBe(404)
    expect((await request('owner', 'GET', conversation((await project('其他项目')).id) + resource)).statusCode).toBe(404)
    await request('owner', 'DELETE', '/api/v1/projects/' + p.id + '/members/' + users.colleague)
    expect((await request('colleague', 'GET', path + resource)).statusCode).toBe(404)
    const edited = await request('owner', 'PATCH', path + '/' + message.id, { text: '请看截图', expectedRevision: 1 })
    expect(edited.json().data.files).toEqual(message.files)
    const removed = await request('owner', 'DELETE', path + '/' + message.id + '?expectedRevision=2')
    expect(removed.json().data.files).toBeUndefined()
    expect((await request('owner', 'GET', path + resource)).statusCode).toBe(404)
    expect((await request('owner', 'POST', path, draft)).json().data.files).toBeUndefined()
    expect(db.prepare('SELECT COUNT(*) AS n FROM project_chat_files').get()).toEqual({ n: 0 })
  })

  it('rejects invalid or oversize chat files without posting a partial message', async () => {
    const path = conversation((await project()).id)
    const file = { name: '说明.txt', mime: 'text/plain', base64: Buffer.from('说明').toString('base64') }
    const send = (files: typeof file[], attachmentIds?: string[]) =>
      request('owner', 'POST', path, { clientRequestId: randomUUID(), text: '', files, attachmentIds })
    for (const invalid of [
      { name: '../说明.txt' }, { name: '说明.exe' }, { name: '说明.txt\u0000.png' }, { mime: 'image/png' },
      { name: '截图.png', mime: 'image/png' }, { base64: '' }, { base64: file.base64 + '!' },
      { base64: Buffer.from('<script>alert(1)</script>').toString('base64') }
    ]) {
      const result = await send([file, { ...file, ...invalid }])
      expect([400, 415, 422]).toContain(result.statusCode)
    }
    expect((await send(Array(11).fill(file))).statusCode).toBe(400)
    expect((await send([file], Array.from({ length: 10 }, () => randomUUID()))).statusCode).toBe(400)
    const large = { ...file, base64: Buffer.alloc(5 * 1024 * 1024, 'a').toString('base64') }
    expect((await send([large, file])).statusCode).toBe(413)
    expect((await request('owner', 'GET', path)).json().data.messages).toEqual([])
    expect((await send([large])).statusCode).toBe(200)
  })

  it('hides file names and blocks file reads when the source message guard changes', async () => {
    const p = await project(), path = conversation(p.id)
    const { docId } = (await upload('owner', p.id, '讨论依据')).json().data
    const draft = {
      clientRequestId: randomUUID(), text: '参考', references: [{ kind: 'document', id: docId }],
      files: [{ name: '附件.md', mime: 'text/markdown', base64: Buffer.from('文件内容').toString('base64') }]
    }
    const message = (await request('owner', 'POST', path, draft)).json().data
    const url = path + '/files/' + message.files[0].id
    expect((await request('owner', 'GET', url)).statusCode).toBe(200)
    db.prepare("UPDATE documents SET status='archived' WHERE id=?").run(docId)
    expect((await request('owner', 'GET', path)).json().data.messages[0].files).toBeUndefined()
    expect((await request('owner', 'GET', url)).statusCode).toBe(404)
    expect((await request('owner', 'POST', path, draft)).json().data.files).toBeUndefined()
  })

  it('keeps one stable ordered message per request, pages by cursor, and revokes membership immediately', async () => {
    const p = await project(), path = conversation(p.id)
    await invite(p.id, 'colleague')
    const draft = { clientRequestId: randomUUID(), text: '记录第一条', mentionIds: [users.owner] }
    const first = (await request('colleague', 'POST', path, draft)).json().data
    expect((await request('colleague', 'POST', path, draft)).json().data.id).toBe(first.id)
    expect((await request('colleague', 'POST', path, { ...draft, text: 'different' })).statusCode).toBe(409)
    const next = (await request('owner', 'POST', path, { ...draft, clientRequestId: randomUUID(), text: '记录第二条', replyTo: first.id })).json().data
    const page = (await request('owner', 'GET', path + '?limit=1')).json().data
    expect(page).toMatchObject({ messages: [{ id: next.id, replyTo: first.id }], hasOlder: true })
    expect((await request('colleague', 'GET', path + '?after=' + first.sequence)).json().data.messages.map((m: { id: string }) => m.id)).toEqual([next.id])
    expect((await request('outsider', 'GET', path)).statusCode).toBe(404)
    const other = await project('其他项目')
    expect((await request('owner', 'POST', conversation(other.id), { ...draft, replyTo: first.id })).statusCode).toBe(400)
    await request('owner', 'DELETE', `/api/v1/projects/${p.id}/members/${users.colleague}`)
    expect((await request('colleague', 'GET', path)).statusCode).toBe(404)
  })

  it('persists a monotonic read cursor per member and counts only other people’s messages', async () => {
    const p = await project(), base = `/api/v1/projects/${p.id}`, path = conversation(p.id)
    await invite(p.id, 'colleague')
    const caps = (await request('colleague', 'GET', '/api/v1/projects/capabilities')).json().data
    expect(caps.projectUnread).toBe(true)
    const readState = async (user: string, url = '/api/v1/projects') => {
      const { data } = (await request(user, 'GET', url)).json()
      return Array.isArray(data) ? data.find((entry: { id: string }) => entry.id === p.id) : data
    }
    const send = async (user: string, url = path) => (await request(user, 'POST', url, {
      clientRequestId: randomUUID(), text: '项目讨论'
    })).json().data
    const read = (user: string, throughSequence: number) => request(user, 'POST', path + '/read', { throughSequence })

    expect(await readState('colleague')).toMatchObject({ lastReadSequence: 0, latestSequence: 0, unreadCount: 0 })
    const first = await send('owner')
    const other = await project('其他项目')
    const unrelated = await send('owner', conversation(other.id))
    await send('colleague')
    const latest = await send('owner')
    const unread = { lastReadSequence: 0, latestSequence: latest.sequence, unreadCount: 2 }
    expect(await readState('colleague', path + '?limit=1')).toMatchObject(unread)
    expect(await readState('colleague', base)).toMatchObject(unread)
    expect(await readState('colleague')).toMatchObject(unread)
    expect(await readState('owner')).toMatchObject({ ...unread, unreadCount: 1 })
    expect((await read('outsider', latest.sequence)).statusCode).toBe(404)
    expect((await read('colleague', unrelated.sequence)).statusCode).toBe(400)
    expect((await read('colleague', latest.sequence + 1)).statusCode).toBe(400)

    const acknowledged = await read('colleague', first.sequence)
    expect(acknowledged.statusCode).toBe(200)
    expect(acknowledged.json().data).toEqual({ ...unread, lastReadSequence: first.sequence, unreadCount: 1 })
    const results = await Promise.all([read('colleague', latest.sequence), read('colleague', first.sequence)])
    expect(results.map(result => result.statusCode)).toEqual([200, 200])
    expect(await readState('colleague')).toMatchObject({ ...unread, lastReadSequence: latest.sequence, unreadCount: 0 })
    expect(await readState('owner')).toMatchObject({ ...unread, unreadCount: 1 })
    const next = await send('owner')
    expect(await readState('colleague')).toMatchObject({
      lastReadSequence: latest.sequence, latestSequence: next.sequence, unreadCount: 1
    })

    await request('owner', 'DELETE', base + '/members/' + users.colleague)
    expect((await read('colleague', next.sequence)).statusCode).toBe(404)
    expect(await readState('colleague')).toBeUndefined()
    expect(db.prepare('SELECT * FROM project_chat_read_states WHERE project_id=? AND user_id=?').get(p.id, users.colleague))
      .toBeUndefined()
  })

  it('lets viewers acknowledge the timeline while excluding withdrawn and visibility-guarded content from reminders', async () => {
    const p = await project(), path = conversation(p.id)
    await invite(p.id, 'colleague', 'viewer')
    const asset = await upload('owner', p.id, '仅用于测试的资料')
    expect(asset.statusCode).toBe(200)
    const { docId } = asset.json().data
    const send = (payload: unknown) => request('owner', 'POST', path, payload)
    const documented = await send({
      clientRequestId: randomUUID(), text: '项目文档引用', references: [{ kind: 'document', id: docId }]
    })
    expect(documented.statusCode).toBe(200)
    const removable = (await send({ clientRequestId: randomUUID(), text: '即将撤回' })).json().data
    const reader = async () => (await request('colleague', 'GET', path)).json().data
    expect(await reader()).toMatchObject({ unreadCount: 2, latestSequence: removable.sequence })
    db.prepare("UPDATE documents SET status='archived' WHERE id=?").run(docId)
    const removed = await request('owner', 'DELETE', path + '/' + removable.id + '?expectedRevision=1')
    expect(removed.statusCode).toBe(200)
    expect(await reader()).toMatchObject({ unreadCount: 0, lastReadSequence: 0, latestSequence: removable.sequence })
    const read = await request('colleague', 'POST', path + '/read', { throughSequence: removable.sequence })
    expect(read.statusCode).toBe(200)
    expect(read.json().data).toEqual({
      unreadCount: 0, lastReadSequence: removable.sequence, latestSequence: removable.sequence
    })
  })

  it('posts linked task and decision cards and atomically publishes one version per file request', async () => {
    const p = await project(), base = `/api/v1/projects/${p.id}`, path = conversation(p.id)
    const message = (await request('owner', 'POST', path, {
      clientRequestId: randomUUID(), text: '验收变更', mentionIds: []
    })).json().data
    const task = (await request('owner', 'POST', base + '/tasks', {
      title: '补测回归场景', sourceMessageId: message.id, clientRequestId: randomUUID()
    })).json().data
    const decisionInput = { content: '把回归场景纳入验收', sourceMessageId: message.id, clientRequestId: randomUUID() }
    const decision = (await request('owner', 'POST', base + '/decisions', decisionInput)).json().data
    expect((await request('owner', 'POST', base + '/decisions', decisionInput)).json().data).toEqual(decision)
    expect((await request('owner', 'PATCH', base + '/decisions/' + decision.id, { expectedRevision: 1, status: 'active' })).statusCode).toBe(200)
    expect((await request('owner', 'PATCH', base + '/tasks/' + task.id, { expectedRevision: 1, status: 'accepted' })).statusCode).toBe(200)
    await invite(p.id, 'colleague')
    const returning = { expectedRevision: 2, status: 'pending', reviewNote: '缺少第二版测试记录' }
    expect((await request('colleague', 'PATCH', base + '/tasks/' + task.id, returning)).statusCode).toBe(403)
    expect((await request('owner', 'PATCH', base + '/tasks/' + task.id, { ...returning, reviewNote: '' })).statusCode).toBe(400)
    expect((await request('owner', 'PATCH', base + '/tasks/' + task.id, returning)).statusCode).toBe(200)
    const fields = { sourceMessageId: message.id, clientRequestId: randomUUID() }
    const first = await upload('owner', p.id, '通用项目证据文档', fields)
    expect(first.statusCode).toBe(200)
    const document = first.json().data
    expect((await upload('owner', p.id, '通用项目证据文档', fields)).json().data).toMatchObject({ docId: document.docId })
    expect((await upload('owner', p.id, 'modified file', fields)).statusCode).toBe(409)
    const timeline = (await request('owner', 'GET', path)).json().data.messages
    expect(timeline).toContainEqual(expect.objectContaining({
      author: { id: 'system', name: '项目工作台', kind: 'system' }, replyTo: message.id,
      text: '工作项已验收', references: [{ id: task.id, kind: 'task', title: '补测回归场景' }]
    }))
    expect(timeline).toContainEqual(expect.objectContaining({
      text: '已确认项目决定', replyTo: message.id, references: [{ id: decision.id, kind: 'decision', title: '把回归场景纳入验收' }]
    }))
    expect(timeline.filter((row: { text: string }) => row.text === '已发布项目文档')).toEqual([expect.objectContaining({
      replyTo: message.id, attachments: [{ id: document.docId, title: 'evidence.txt', version: 1 }]
    })])
    const board = (await request('owner', 'GET', base)).json().data
    expect(board.tasks[0]).toMatchObject({ sourceMessageId: message.id, status: 'pending', reviewNote: '缺少第二版测试记录' })
    expect(timeline).toContainEqual(expect.objectContaining({ replyTo: message.id, text: '工作项已退回\n缺少第二版测试记录' }))
    expect(board.decisions[0].sourceMessageId).toBe(message.id)
  })

  it('publishes a linked desktop output once using its stable publication key', async () => {
    const p = await project(), path = conversation(p.id)
    const message = (await request('owner', 'POST', path, {
      clientRequestId: randomUUID(), text: '请交付验收文档'
    })).json().data
    const fields = { sourceMessageId: message.id, clientRequestId: `output:asset_${randomUUID()}:${message.id}` }
    const content = '桌面任务交付的验收文档'
    const first = await upload('owner', p.id, content, fields)
    expect(first.statusCode).toBe(200)
    const { docId, familyId } = first.json().data
    const replay = await upload('owner', p.id, content, fields)
    expect(replay.statusCode).toBe(200)
    expect(replay.json().data).toMatchObject({ docId, familyId })
    expect((await upload('owner', p.id, 'changed bytes', fields)).statusCode).toBe(409)
    expect((await upload('owner', p.id, content, { ...fields, clientRequestId: 'output:bad/key' })).statusCode).toBe(400)
    expect((await upload('owner', p.id, content, { ...fields, clientRequestId: 'a'.repeat(129) })).statusCode).toBe(400)
    const timeline = (await request('owner', 'GET', path)).json().data.messages
    expect(timeline.filter((row: { text: string }) => row.text === '已发布项目文档')).toEqual([expect.objectContaining({
      replyTo: message.id, attachments: [{ id: docId, title: 'evidence.txt', version: 1 }]
    })])
  })

  it('keeps explicitly supplied document excerpts when Echo falls back and their contents do not match the query terms', async () => {
    const p = await project(), path = conversation(p.id)
    await invite(p.id, 'colleague')
    const excerpt = 'VX8Q-4572-NATIVE'
    const question = '附件里记录的签收号码是什么？'
    expect(lexicalOverlapScore(question, excerpt)).toBe(0)
    const published = await upload('owner', p.id, excerpt)
    expect(published.statusCode).toBe(200)
    const { docId } = published.json().data
    await drain(app.deps)

    const attached = await request('owner', 'POST', path, {
      clientRequestId: randomUUID(), text: question, mentionIds: ['echo'], attachmentIds: [docId]
    })
    expect(attached.statusCode).toBe(200)
    const attachedId = attached.json().data.id
    const original = await request('owner', 'POST', path, {
      clientRequestId: randomUUID(), text: '交付资料已上传。', attachmentIds: [docId]
    })
    expect(original.statusCode).toBe(200)
    const quoted = await request('colleague', 'POST', path, {
      clientRequestId: randomUUID(), text: question, mentionIds: ['echo'], replyTo: original.json().data.id
    })
    expect(quoted.statusCode).toBe(200)
    for (const sourceId of [attachedId, quoted.json().data.id]) {
      await vi.waitFor(async () => {
        const rows = (await request('colleague', 'GET', path)).json().data.messages
        const echo = rows.find((row: { author: { kind: string }; replyTo: string }) =>
          row.author.kind === 'echo' && row.replyTo === sourceId)
        expect(echo).toMatchObject({
          text: expect.stringMatching(/^我找到以下项目记录[^\n]*\n\n- VX8Q-4572-NATIVE \[cit-\d+\]/)
        })
        expect(echo.references[0]).toEqual({ kind: 'document', id: docId, title: 'evidence.txt · v1' })
        expect(echo.references.filter((reference: { id: string }) => reference.id === docId)).toHaveLength(1)
        expect(echo.text.match(/VX8Q-4572-NATIVE/g)).toHaveLength(1)
      }, { timeout: 5000 })
    }
  })

  it('grounds Echo in public project sources and cuts off indexed document references when audience clearance changes', async () => {
    const p = await project(), path = conversation(p.id)
    db.prepare('UPDATE users SET clearance=2 WHERE id=?').run(users.owner)
    const uploadResult = (await upload('owner', p.id, '验收口径：所有客户端要检查断线恢复。')).json().data
    await drain(app.deps)
    const docId = uploadResult.docId as string
    db.prepare('UPDATE documents SET sensitivity=2 WHERE id=?').run(docId)
    db.prepare('UPDATE chunks SET sensitivity=2 WHERE doc_id=?').run(docId)
    const source = (await request('owner', 'POST', path, {
      clientRequestId: randomUUID(), text: '请说明断线恢复的验收口径', mentionIds: ['echo'], attachmentIds: [docId]
    })).json().data
    await vi.waitFor(async () => {
      const rows = (await request('owner', 'GET', path)).json().data.messages
      expect(rows).toContainEqual(expect.objectContaining({
        author: expect.objectContaining({ kind: 'echo' }), replyTo: source.id,
        references: expect.arrayContaining([expect.objectContaining({ kind: 'document', id: docId })])
      }))
    }, { timeout: 5000 })
    const beforePermission = (await request('owner', 'GET', path)).json().data.historyRevision
    await invite(p.id, 'colleague', 'viewer')
    const afterPermission = (await request('colleague', 'GET', path)).json().data
    expect(afterPermission.historyRevision).not.toBe(beforePermission)
    const rows = afterPermission.messages
    const protectedReply = rows.find((row: { author: { kind: string } }) => row.author.kind === 'echo')
    expect(protectedReply).toMatchObject({ text: '这条消息引用的资料已不再对项目公开。', attachments: [], references: [] })
    expect(rows[0].attachments).toEqual([])
    expect((await request('owner', 'POST', path, { clientRequestId: randomUUID(), text: '', attachmentIds: [docId] })).statusCode).toBe(403)
    expect((await request('colleague', 'POST', path, { clientRequestId: randomUUID(), text: '不可发送' })).statusCode).toBe(403)
  })

  it('searches authorized project document titles and indexed content without exposing snippets', async () => {
    const p = await project(), other = await project('独立项目'), path = conversation(p.id) + '/documents'
    db.prepare('UPDATE users SET clearance=2 WHERE id=?').run(users.owner)
    const current = (await upload('owner', p.id, '对连接器进行冷启动验证。交付物是故障回放报告。')).json().data.docId
    await upload('owner', other.id, '对连接器进行冷启动验证。交付物是故障回放报告。')
    expect((await request('owner', 'GET', path + '?q=evidence.txt')).json().data).toEqual({ ids: [current] })
    await drain(app.deps)
    const search = path + '?q=' + encodeURIComponent('故障回放报告')
    expect((await request('owner', 'GET', search)).json().data).toEqual({ ids: [current] })
    expect((await request('outsider', 'GET', search)).statusCode).toBe(404)
    db.prepare('UPDATE documents SET sensitivity=2 WHERE id=?').run(current)
    db.prepare('UPDATE chunks SET sensitivity=2 WHERE doc_id=?').run(current)
    expect((await request('owner', 'GET', search)).json().data).toEqual({ ids: [current] })
    await invite(p.id, 'colleague', 'viewer')
    expect((await request('owner', 'GET', search)).json().data).toEqual({ ids: [] })
    expect((await request('colleague', 'GET', path + '?q=evidence.txt')).json().data).toEqual({ ids: [] })
  })

  it('runs a mentioned expert and persists isolated work memory on the organization server', async () => {
    const p = await project(), path = conversation(p.id), expertId = randomUUID()
    await invite(p.id, 'colleague')
    const expert = { name: '测试专家', role: '影响范围', instructions: '核对实际测试风险', mode: 'mention' }
    expect((await request('colleague', 'PUT', path + '/experts/' + expertId, expert)).statusCode).toBe(403)
    expect((await request('owner', 'PUT', path + '/experts/' + expertId, expert)).statusCode).toBe(200)
    vi.mocked(callStructuredChat).mockResolvedValue({
      text: '建议补测恢复后检查文件版本。', citationIds: ['cit-1'], memory: '恢复后应检查文件版本。'
    })
    const source = (await request('colleague', 'POST', path, {
      clientRequestId: randomUUID(), text: '请核对重启场景的验证方式', mentionIds: [expertId]
    })).json().data
    await vi.waitFor(async () => {
      const rows = (await request('owner', 'GET', path)).json().data.messages
      expect(rows).toContainEqual(expect.objectContaining({
        replyTo: source.id, author: { id: expertId, name: '测试专家', kind: 'expert' }, text: '建议补测恢复后检查文件版本。'
      }))
    }, { timeout: 5000 })
    expect(db.prepare('SELECT project_id AS projectId,expert_id AS expertId,text FROM project_chat_expert_memories').all())
      .toEqual([{ projectId: p.id, expertId, text: '恢复后应检查文件版本。' }])
    await request('owner', 'DELETE', path + '/experts/' + expertId)
    const after = (await request('colleague', 'GET', path)).json().data
    expect(after.experts).toEqual([])
    expect(after.messages[1].author.id).toBe(expertId)
  })

  it('preserves approved expert instructions on a mode change and rejects a late reply after editing its source', async () => {
    const p = await project(), path = conversation(p.id), expertId = randomUUID()
    await invite(p.id, 'colleague')
    await request('owner', 'PUT', path + '/experts/' + expertId, {
      name: '验证专家', role: '测试', instructions: '这是一份已批准的专家说明', mode: 'mention'
    })
    await request('owner', 'PUT', path + '/experts/' + expertId, { name: '验证专家', role: '测试', mode: 'paused' })
    expect(db.prepare('SELECT instructions FROM project_chat_experts WHERE project_id=? AND id=?').get(p.id, expertId))
      .toEqual({ instructions: '这是一份已批准的专家说明' })
    await request('owner', 'PUT', path + '/experts/' + expertId, { name: '验证专家', mode: 'mention' })
    let finish: (value: { text: string; citationIds: string[] }) => void = () => undefined
    vi.mocked(callStructuredChat).mockImplementation(() => new Promise(resolve => { finish = resolve as typeof finish }))
    const source = (await request('colleague', 'POST', path, {
      clientRequestId: randomUUID(), text: '原验收问题', mentionIds: [expertId]
    })).json().data
    await vi.waitFor(() => expect(callStructuredChat).toHaveBeenCalled(), { timeout: 4000 })
    const edit = { expectedRevision: 1, text: '已更正验收问题' }
    const beforeHistory = (await request('colleague', 'GET', path)).json().data.historyRevision
    expect((await request('owner', 'PATCH', path + '/' + source.id, edit)).statusCode).toBe(403)
    const edited = (await request('colleague', 'PATCH', path + '/' + source.id, edit)).json().data
    expect(edited).toMatchObject({ revision: 2, text: edit.text, withdrawn: false })
    expect((await request('colleague', 'PATCH', path + '/' + source.id, edit)).json().data).toEqual(edited)
    expect((await request('colleague', 'PATCH', path + '/' + source.id, { ...edit, text: '会覆盖他人更新' })).statusCode).toBe(409)
    finish({ text: '对原问题的过期回答', citationIds: ['cit-1'] })
    await vi.waitFor(async () => {
      const state = (await request('owner', 'GET', path)).json().data
      expect(state.pendingReplies).toBe(0)
      expect(state.historyRevision).not.toBe(beforeHistory)
      expect(state.messages).toEqual([edited])
    })
    const remove = path + '/' + source.id + '?expectedRevision=2'
    const retracted = (await request('owner', 'DELETE', remove)).json().data
    expect(retracted).toMatchObject({ revision: 3, text: '消息已撤回。', withdrawn: true })
    expect((await request('owner', 'DELETE', remove)).json().data).toEqual(retracted)
    expect(db.prepare('SELECT count(*) AS n FROM project_chat_message_history').get()).toEqual({ n: 2 })
    expect(db.prepare("SELECT count(*) AS n FROM audit_logs WHERE action='project_message_retract'").get()).toEqual({ n: 1 })
  })

  it('hides completed model replies and disallows further use after an evidence message is retracted', async () => {
    const p = await project(), path = conversation(p.id), expertId = randomUUID()
    await request('owner', 'PUT', path + '/experts/' + expertId, { name: '验证专家', mode: 'mention' })
    vi.mocked(callStructuredChat).mockResolvedValue({ text: '已结合原输入作答。', citationIds: ['cit-1'] })
    const source = (await request('owner', 'POST', path, {
      clientRequestId: randomUUID(), text: '调查项目问题', mentionIds: [expertId]
    })).json().data
    await vi.waitFor(async () => {
      const rows = (await request('owner', 'GET', path)).json().data.messages
      expect(rows[1]).toMatchObject({ text: '已结合原输入作答。', references: [expect.objectContaining({ id: source.id })] })
    }, { timeout: 5000 })
    await request('owner', 'DELETE', path + '/' + source.id + '?expectedRevision=1')
    const rows = (await request('owner', 'GET', path)).json().data.messages
    expect(rows[1]).toMatchObject({ text: '这条消息引用的资料已不再对项目公开。', references: [] })
    expect((await request('owner', 'POST', path, {
      clientRequestId: randomUUID(), text: '重新处理', replyTo: source.id
    })).statusCode).toBe(403)
  })

  it('lets an expert explicitly mention another mention-only expert without creating a reply loop', async () => {
    const p = await project(), path = conversation(p.id)
    const firstId = randomUUID(), secondId = randomUUID()
    await request('owner', 'PUT', path + '/experts/' + firstId, { name: '接口专家', mode: 'mention' })
    await request('owner', 'PUT', path + '/experts/' + secondId, { name: '测试专家', mode: 'mention' })
    vi.mocked(callStructuredChat).mockImplementation(async (_db, _cfg, req) => {
      const prompt = JSON.parse(req.user) as { expert: { name: string }; handoffCandidates: Array<{ id: string }> }
      return prompt.expert.name === '接口专家'
        ? { text: '已确认接口口径，请核对断线验收项。', citationIds: ['cit-1'], mentionExpertId: secondId }
        : { text: '已核对断线恢复。', citationIds: ['cit-1'], mentionExpertId: firstId }
    })
    await request('owner', 'POST', path, { clientRequestId: randomUUID(), text: '请复核接口和验收范围', mentionIds: [firstId] })
    await vi.waitFor(async () => {
      const state = (await request('owner', 'GET', path)).json().data
      expect(state.pendingReplies).toBe(0)
      expect(state.messages.slice(1)).toEqual([
        expect.objectContaining({ author: expect.objectContaining({ id: firstId }), mentions: [secondId] }),
        expect.objectContaining({ author: expect.objectContaining({ id: secondId }), mentions: [] })
      ])
      expect(state.messages[2].replyTo).toBe(state.messages[1].id)
    }, { timeout: 5000 })
  })

  it('limits proactive replies to a specialist and one independent follow-up', async () => {
    const p = await project(), path = conversation(p.id)
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    for (const [i, id] of ids.entries()) {
      await request('owner', 'PUT', path + '/experts/' + id, { name: '专家 ' + i, mode: 'proactive' })
    }
    vi.mocked(callStructuredChat).mockImplementation(async (_db, _cfg, request) => {
      const parsed = JSON.parse(request.user)
      return parsed.candidates
        ? { expertId: (parsed.candidates as Array<{ id: string }>).find(candidate => ids.includes(candidate.id))?.id ?? null }
        : { text: '发现需要补充验证的边界。', citationIds: ['cit-1'] }
    })
    await request('owner', 'POST', path, { clientRequestId: randomUUID(), text: '恢复流程有边界问题', mentionIds: [] })
    await vi.waitFor(async () => {
      const state = (await request('owner', 'GET', path)).json().data
      expect(state.pendingReplies).toBe(0)
      expect(state.messages.filter((row: { author: { kind: string } }) => row.author.kind === 'expert')).toHaveLength(2)
    }, { timeout: 6200 })
  })

  it('lists only organization-approved models, keeps overrides separate per project, and checks settings revisions', async () => {
    const p = await project(), other = await project('其他项目'), path = conversation(p.id) + '/settings'
    await invite(p.id, 'colleague')
    const before = (await request('owner', 'GET', path)).json().data
    expect(before).toMatchObject({
      revision: 1, canManage: true, modelId: null, activeModelId: 'test', scopeIds: [],
      modelOptions: [{ id: 'test', label: 'test' }, { id: 'approved-specialist', label: 'approved-specialist' }]
    })
    expect(before).not.toHaveProperty('chatKey')
    expect(before).not.toHaveProperty('chatBaseUrl')
    expect((await request('outsider', 'GET', path)).statusCode).toBe(404)
    expect((await request('colleague', 'PATCH', path, { expectedRevision: 1, modelId: 'approved-specialist' })).statusCode).toBe(403)
    expect((await request('owner', 'PATCH', path, { expectedRevision: 1, modelId: 'unapproved' })).statusCode).toBe(400)
    const changed = (await request('owner', 'PATCH', path, { expectedRevision: 1, modelId: 'approved-specialist' })).json().data
    expect(changed).toMatchObject({ revision: 2, modelId: 'approved-specialist', activeModelId: 'approved-specialist' })
    expect((await request('owner', 'PATCH', path, { expectedRevision: 1, modelId: null })).statusCode).toBe(409)
    expect((await request('colleague', 'GET', path)).json().data).toMatchObject({ canManage: false, modelId: 'approved-specialist' })
    expect((await request('owner', 'GET', conversation(other.id) + '/settings')).json().data).toMatchObject({ modelId: null, activeModelId: 'test' })
    const reset = (await request('owner', 'PATCH', path, { expectedRevision: 2, modelId: null })).json().data
    expect(reset).toMatchObject({ revision: 3, modelId: null, activeModelId: 'test' })
  })

  it('retrieves common configured scopes with the chosen model and revokes prior answers and linked work when scope access changes', async () => {
    const p = await project(), other = await project('有权限的项目'), path = conversation(p.id), expert = randomUUID()
    await invite(p.id, 'colleague')
    const common = () => request('owner', 'GET', path + '/settings')
    expect((await common()).json().data.scopeOptions).not.toContainEqual(expect.objectContaining({ id: other.scopeId }))
    const privateScope = 'personal-' + users.owner
    const target = { expectedRevision: 1, modelId: 'approved-specialist', scopeIds: [other.scopeId] }
    expect((await request('owner', 'PATCH', path + '/settings', target)).statusCode).toBe(400)
    expect((await request('owner', 'PATCH', path + '/settings', { ...target, scopeIds: [privateScope] })).statusCode).toBe(400)
    await invite(other.id, 'colleague')
    expect((await common()).json().data.scopeOptions).toContainEqual({ id: other.scopeId, name: '有权限的项目', kind: 'team' })
    expect((await request('owner', 'PATCH', path + '/settings', target)).json().data.scopeIds).toEqual([other.scopeId])

    const secret = '北极星恢复清单的夜间校验手册。'
    const external = (await upload('owner', other.id, secret)).json().data.docId
    await drain(app.deps)
    await request('owner', 'PUT', path + '/experts/' + expert, { name: '恢复专家', mode: 'mention' })
    vi.mocked(callStructuredChat).mockImplementation(async (_db, _cfg, req) => {
      const prompt = JSON.parse(req.user) as { expert?: unknown; evidence: Array<{ citationId: string; text: string }> }
      if (!prompt.expert) return null
      const found = prompt.evidence.find(evidence => evidence.text.includes(secret))
      return { text: found ? secret : '当前没有可共享的恢复文档。', citationIds: found ? [found.citationId] : [], memory: found ? secret : '' }
    })
    const question = '北极星恢复清单和夜间校验手册有哪些参考资料？'
    const legacy = await request('colleague', 'POST', '/api/v1/projects/' + p.id + '/ask', { question, contextOnly: true })
    expect(legacy.json().data.answer).toContain(secret)
    await request('colleague', 'POST', path, { clientRequestId: randomUUID(), text: question, mentionIds: [expert] })
    await vi.waitFor(async () => {
      const state = (await request('owner', 'GET', path)).json().data
      expect(state.messages).toContainEqual(expect.objectContaining({
        text: secret, references: [expect.objectContaining({ kind: 'document', id: external })]
      }))
    }, { timeout: 5000 })
    expect(vi.mocked(callStructuredChat).mock.calls[0][2].projectModelId).toBe('approved-specialist')

    const original = (await request('owner', 'GET', path)).json().data
    const answer = original.messages.find((message: { text: string }) => message.text === secret)
    expect((await request('owner', 'POST', '/api/v1/projects/' + p.id + '/tasks', {
      title: secret, sourceMessageId: answer.id
    })).statusCode).toBe(200)
    expect((await request('colleague', 'GET', '/api/v1/projects/' + p.id)).json().data.tasks).toHaveLength(1)
    await request('owner', 'DELETE', '/api/v1/projects/' + other.id + '/members/' + users.colleague)
    const latest = (await request('colleague', 'GET', path)).json().data
    expect(latest.historyRevision).not.toBe(original.historyRevision)
    expect(latest.messages).toContainEqual(expect.objectContaining({ id: answer.id, text: '这条消息引用的资料已不再对项目公开。', references: [] }))
    expect((await request('colleague', 'GET', '/api/v1/projects/' + p.id)).json().data.tasks).toHaveLength(0)
    const restrictedSettings = (await request('colleague', 'GET', path + '/settings')).json().data
    expect(restrictedSettings.scopeIds).toEqual([])
    expect(restrictedSettings.scopeOptions).not.toContainEqual(expect.objectContaining({ id: other.scopeId }))
    expect((await common()).json().data.scopeIds).toEqual([other.scopeId])
    const fallback = await request('colleague', 'POST', '/api/v1/projects/' + p.id + '/ask', { question, contextOnly: true })
    expect(fallback.json().data.answer).not.toContain(secret)
  })
})

describe('opt-in Echo answers', () => {
  const image = {name: '截图.png', mime: 'image/png', base64: createCanvas(20,20).toBuffer('image/png').toString('base64')}
  const uploadInput = {source: 'upload', index: 0}
  const legacy = (inputs: unknown[]) => ({ version:1, gatewayRevision:1, intent:'auto', inputs, coverage:'question', publicSearch:'off' })
  const draft = (inputs: unknown[] = [uploadInput]) => ({
    clientRequestId: randomUUID(), text: '@Echo 这几个模型哪个适合写代码？', mentionIds: ['echo'],
    echoRequest: inputs.length ? {...legacy(inputs),version:2, policyRevision:1,documentMode:'auto',
      capabilityRevision:documentCapabilities(db,app.deps.cfg,resolveChatConfig(db,app.deps.cfg)).revision,
      allowedTransfers:inputs.map((_,index)=>({index,recipient:'main',forms:['text','pageImage','embeddedImage']}))}
      : legacy([])
  })
  const visualAnswer = (answer:string, text = '仅本轮可见') => ({
    mode:'general', answer, observations:[{id:'img-1',page:1,text}]
  })
  async function answer(path: string, replyTo: string) {
    return vi.waitFor(async () => {
      const rows = (await request('owner', 'GET', path)).json().data.messages
      const result = rows.find((m: any) => m.replyTo === replyTo && m.author.kind === 'echo')
      expect(result).toBeDefined()
      return result
    }, { timeout: 5000 })
  }
  beforeEach(() => {
    Object.assign(app.deps.cfg, {projectEchoAnalysis:true, documentPlanner:true, directDocumentVision:true})
    recordProbe(db,app.deps.cfg,resolveChatConfig(db,app.deps.cfg),'verified',4)
  })

  it('accepts only separately authorized V2 inputs against the live policy and retains strict V1', async () => {
    const path = conversation((await project()).id)
    const capabilities = async () => (await request('owner','GET','/api/v1/projects/capabilities')).json().data
    app.deps.cfg.documentPlanner = false
    expect((await capabilities()).documentPlanVersion).toBeUndefined()
    app.deps.cfg.documentPlanner = true
    expect((await capabilities()).documentPlanVersion).toBe(1)
    const settings = (await request('owner','GET',path + '/settings')).json().data
    const grant = { index:0, recipient:'main', forms:['text'] }
    const current = { ...draft().echoRequest, version:2, policyRevision:settings.revision,
      capabilityRevision:settings.documentCapabilities.revision, documentMode:'text', allowedTransfers:[grant] }
    const send = (change: object) => request('owner','POST',path,{...draft(),files:[image],echoRequest:{...current,...change}})
    expect((await send({version:1})).statusCode).toBe(400)
    expect((await send({policyRevision:99})).statusCode).toBe(409)
    expect((await send({capabilityRevision:'0'.repeat(64)})).statusCode).toBe(409)
    expect((await send({publicSearch:'policy'})).statusCode).toBe(400)
    for (const allowedTransfers of [[],[grant,grant],[{...grant,index:1}],[{...grant,url:'https://external.test'}],
      [{...grant,forms:['original']}],[{...grant,pages:[2,2]}],[{...grant,forms:['text','pageImage']}]]){
      expect((await send({allowedTransfers})).statusCode).toBe(400)
    }
    const caption = vi.fn()
    app.deps.vlmClient = {configured:true,model:'vision',host:'vision.example',caption}
    const sent = (await send({})).json().data
    expect((await answer(path,sent.id)).text).toContain('仅文字')
    expect(caption).not.toHaveBeenCalled()
    app.deps.cfg.documentPlanner = false
    expect((await send({})).statusCode).toBe(409)
  })

  it('intersects V2 page grants with question scope before summaries and suppresses every local-only transfer', async () => {
    app.deps.cfg.documentPlanner = true
    const path = conversation((await project()).id)
    const settings = (await request('owner','GET',path + '/settings')).json().data
    const file = {name:'汇报.pptx',mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      base64:await presentation().generateAsync({type:'base64'})}
    const send = async (text: string, files = [file]) => {
      const msg = draft(files.map((_,index) => ({source:'upload',index})))
      const sent = await request('owner','POST',path,{...msg,text,files,echoRequest:{...msg.echoRequest,
        version:2, policyRevision:settings.revision, capabilityRevision:settings.documentCapabilities.revision,
        documentMode:'auto',allowedTransfers:files.map((_,index) => ({index,recipient:'main',forms:['text'],pages:[2]}))}})
      expect(sent.statusCode).toBe(200)
      return answer(path,sent.json().data.id)
    }
    await send('概括指定范围')
    expect(callStructuredChat).toHaveBeenCalledTimes(1)
    const requestText = vi.mocked(callStructuredChat).mock.calls[0][2].user
    expect(requestText).toContain('正文1')
    expect(requestText).not.toMatch(/首页|正文4|销量|PRIVATE/)
    vi.mocked(callStructuredChat).mockClear()
    await send('只给第 1 页')
    const blocked = await request('owner','POST',path,{...draft(),files:[file],text:'只在本机，不要上传'})
    expect(blocked.statusCode).toBe(409)
    expect(blocked.body).toContain('本机')
    expect(db.prepare('SELECT count(*) FROM project_chat_files').pluck().get()).toBe(2)
    await send('第 2 页', [file,file])
    expect(callStructuredChat).not.toHaveBeenCalled()
  })

  it('sends only explicit public keywords to the configured search host and checks policy changes', async () => {
    const path = conversation((await project('保密项目')).id)
    const config = app.deps.cfg
    const settings = async () => (await request('owner','GET',path + '/settings')).json().data
    expect((await settings()).publicSearch).toBeUndefined()
    config.projectSearchUrl = 'https://search.test/query'
    config.projectSearchKey = 'SECRET_KEY'
    const policy = (await settings()).publicSearch
    expect(policy).toEqual({ host:'search.test', revision:expect.any(String) })
    const payload = (keywords: string) => ({
      ...draft([]), text: '@Echo 客户北风内部成本 86753，请核实公开版本信息',
      echoRequest: {...draft([]).echoRequest, publicSearch:'policy', search:{keywords, revision:policy.revision}}
    })
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({results:[
      {title:'官方说明', url:'https://docs.test/release', snippet:'版本说明摘要'},
      {title:'无效地址', url:'javascript:code', snippet:'不可信内容'}
    ]}))
    try {
      vi.mocked(callStructuredChat).mockResolvedValue({mode:'general', answer:'参考公开说明。'})
      for (const bad of ['保密项目', '成本 86753', 'test@example.com', 'http://local', '']) {
        expect((await request('owner','POST',path,payload(bad))).statusCode).toBe(400)
      }
      const body = payload('TypeScript 5.8 release')
      const sent = await request('owner','POST',path,body)
      expect(sent.statusCode).toBe(200)
      const result = await answer(path,sent.json().data.id)
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(fetcher).toHaveBeenCalledWith(config.projectSearchUrl,expect.objectContaining({
        body:JSON.stringify({query:'TypeScript 5.8 release'}),redirect:'error'
      }))
      expect(result.text).toContain('https://docs.test/release')
      expect(result.text).toMatch(/公开搜索.*20\d\d-/)
      const user = vi.mocked(callStructuredChat).mock.calls[0][2].user
      expect(user).toContain('版本说明摘要')
      expect(user).not.toMatch(/SECRET_KEY|不可信内容/)
      config.projectSearchUrl = 'https://other.test/'
      expect((await request('owner','POST',path,payload('TypeScript'))).statusCode).toBe(409)
      config.projectSearchUrl = undefined
      expect((await request('owner','POST',path,payload('TypeScript'))).statusCode).toBe(409)
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally { fetcher.mockRestore() }
  })

  it('does not invent web evidence on search failure or send the question when search is off', async () => {
    app.deps.cfg.projectSearchUrl = 'https://search.test/query'
    const path = conversation((await project()).id)
    const policy = (await request('owner','GET',path)).json().data.publicSearch
    expect(policy?.host).toBe('search.test')
    const fetcher = vi.spyOn(globalThis,'fetch').mockRejectedValue(new Error('INTERNAL'))
    try {
      const payload = {...draft([]),echoRequest:{...draft([]).echoRequest, publicSearch:'policy',
        search:{keywords:'Rust edition',revision:policy.revision}}}
      const sent = await request('owner','POST',path,payload)
      const failure = await answer(path,sent.json().data.id)
      expect(failure.text).toContain('公开搜索失败')
      expect(failure.text).not.toContain('INTERNAL')
      expect(callStructuredChat).not.toHaveBeenCalled()
      vi.mocked(callStructuredChat).mockResolvedValue({mode:'general',answer:'离线建议'})
      await answer(path,(await request('owner','POST',path,draft([]))).json().data.id)
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(JSON.parse(vi.mocked(callStructuredChat).mock.calls[0][2].user).publicResults).toBeUndefined()
    } finally { fetcher.mockRestore() }
  })

  it('blocks selected documents when only screenshots are enabled, including quotes and queued work',async()=>{
    const path = conversation((await project()).id)
    const doc = {name:'私有正文.txt',mime:'text/plain',base64:Buffer.from('DISABLED_CONTENT').toString('base64')}
    app.deps.cfg.projectEchoDocuments = false
    expect((await request('owner','GET','/api/v1/projects/capabilities')).json().data.projectEchoDocuments).toBe(false)
    const stored = (await request('owner','POST',path,{clientRequestId:randomUUID(),text:'分享',files:[doc]})).json().data
    const reply = {source:'reply',messageId:stored.id,revision:stored.revision,fileId:stored.files[0].id}
    expect((await request('owner','POST',path,{...draft([reply]),replyTo:stored.id})).statusCode).toBe(409)
    expect((await request('owner','POST',path,{...draft(),files:[doc]})).statusCode).toBe(409)
    expect((await request('owner','GET',path)).json().data.messages).toHaveLength(1)
    app.deps.cfg.projectEchoDocuments = true
    const pending = await request('owner','POST',path,{...draft(),files:[doc]})
    expect(pending.statusCode).toBe(200)
    app.deps.cfg.projectEchoDocuments = false
    await vi.waitFor(async()=>{
      const messages = (await request('owner','GET',path)).json().data.messages
      expect(messages.find((m:any)=>m.id===pending.json().data.id)?.echoCancelled).toBe(true)
    },{timeout:5000})
    app.deps.vlmClient = {configured:true,model:'test',caption:vi.fn(async ()=>'SCREENSHOT')}
    vi.mocked(callStructuredChat).mockResolvedValue({mode:'general',answer:'已读截图'})
    const result = await request('owner','POST',path,{...draft(),files:[image,doc]})
    expect(result.statusCode).toBe(409)
    expect(JSON.stringify(vi.mocked(callStructuredChat).mock.calls.map(call=>call[2].user))).not.toContain('DISABLED_CONTENT')
  })

  it('rejects consent from a stale vision gateway before saving new messages', async () => {
    const path = conversation((await project()).id)
    const caps = (await request('owner','GET','/api/v1/projects/capabilities')).json().data
    expect(caps.projectEchoRevision).toBe(1)
    db.prepare("UPDATE gateway_settings SET revision=revision+1 WHERE id='default'").run()
    const sent = await request('owner','POST',path,{...draft(),files:[image]})
    expect(sent.statusCode).toBe(409)
    expect((await request('owner','GET',path)).json().data.messages).toEqual([])
  })

  it('keeps a group upload private from vision until selected for Echo, then answers exactly once', async () => {
    const p = await project('123'), path = conversation(p.id)
    const caption = vi.fn(async () => '候选名称 VISION_123_ONLY')
    app.deps.vlmClient = {configured:true, model:'test', caption}
    vi.mocked(callStructuredChat).mockResolvedValue(visualAnswer('建议使用同一个仓库做对照测试。'))
    const caps = (await request('owner','GET','/api/v1/projects/capabilities')).json().data
    expect(caps).toMatchObject({projectEchoAnalysis:true, projectEchoMainOnly:true, projectEchoDocuments:true})
    const shared = {clientRequestId:randomUUID(), text:'仅分享',files:[image]}
    expect((await request('owner','POST',path,shared)).statusCode).toBe(200)
    const body = {...draft(), files:[image, {name:'未勾选.txt',mime:'text/plain',base64:Buffer.from('DO_NOT_INCLUDE').toString('base64')}]}
    const sent = await request('owner','POST',path,body)
    expect(sent.statusCode).toBe(200)
    const id = sent.json().data.id
    expect((await request('owner','POST',path,body)).json().data.id).toBe(id)
    expect((await request('owner','POST',path,{...body,echoRequest:draft([]).echoRequest})).statusCode).toBe(409)
    const result = await answer(path,id)
    expect(result.text).toContain('建议使用同一个仓库')
    expect(result.references).toContainEqual(expect.objectContaining({kind:'message',id,title:expect.stringContaining('截图.png')}))
    const inputs = vi.mocked(callStructuredChat).mock.calls.map(call=>call[2].user).join('\n')
    expect(inputs).not.toContain('VISION_123_ONLY')
    expect(inputs).not.toMatch(/DO_NOT_INCLUDE|未勾选|iVBORw0K/)
    expect(caption).not.toHaveBeenCalled()
    expect(vi.mocked(callStructuredChat).mock.calls[0][2].images).toHaveLength(1)
    expect((await request('owner','GET','/api/v1/projects/'+p.id)).json().data.assets).toEqual([])
    await request('owner','DELETE',path+'/'+id+'?expectedRevision=1')
    expect((await answer(path,id)).text).not.toContain('建议使用同一个仓库')
  })

  it('rejects selections outside this message, project, revision or author before saving', async () => {
    const p = await project('123'), path = conversation(p.id)
    await invite(p.id,'colleague')
    const other = conversation((await project('123')).id)
    const postFile = async (who: string, url: string) => (await request(who,'POST',url,{clientRequestId:randomUUID(),text:'',files:[image]})).json().data
    const own = await postFile('owner',path), theirs = await postFile('colleague',path), foreign = await postFile('owner',other)
    const quoted = {source:'reply',messageId:own.id,revision:1,fileId:own.files[0].id}
    for (const body of [draft(),{...draft(),files:[image],mentionIds:[]},{...draft([uploadInput,uploadInput]),files:[image]},
      draft([quoted]),{...draft([{...quoted,revision:2}]),replyTo:own.id},
      {...draft([{...quoted,fileId:foreign.files[0].id}]),replyTo:own.id},
      {...draft([{...quoted,messageId:theirs.id,fileId:theirs.files[0].id}]),replyTo:theirs.id}]) {
      expect([400,403,409]).toContain((await request('owner','POST',path,body)).statusCode)
    }
    expect((await request('owner','GET',path)).json().data.messages).toHaveLength(2)
    const result = await request('owner','POST',path,{...draft([quoted]),replyTo:own.id})
    expect(result.statusCode).toBe(200)
    const reply = await answer(path,result.json().data.id)
    expect(reply.text).toContain('未取得有效的图文回执')
    expect(reply.text).not.toContain('项目依据')
  })

  it('isolates homonymous projects and never retrieves project history for a general question', async () => {
    const path = conversation((await project('123')).id)
    const other = conversation((await project('123')).id)
    for (let i = 2; i < 100; i++) await project('干扰项目' + i)
    await request('owner','POST',other,{clientRequestId:randomUUID(),text:'OTHER_PROJECT_SECRET'})
    await request('owner','POST',path,{clientRequestId:randomUUID(),text:'LOCAL_ONLY'})
    const retrieve = vi.spyOn(app.deps.retriever,'retrieve')
    vi.mocked(callStructuredChat).mockImplementation(async (_db,_cfg,req) => {
      if (!req.system.startsWith('你是当前项目的 Echo')) return null
      return req.user.includes('确认的版本号')
        ? {mode:'project',answer:'未核实的说法'}
        : {mode:'general',answer:'可以先写测试。'}
    })
    const sent = await request('owner','POST',path,draft([]))
    expect(sent.statusCode).toBe(200)
    expect((await answer(path,sent.json().data.id)).text).toContain('先写测试')
    expect(retrieve).not.toHaveBeenCalled()
    const fact = await request('owner','POST',path,{...draft([]),text:'@Echo 我们确认的版本号是多少？'})
    expect((await answer(path,fact.json().data.id)).text).not.toContain('未核实的说法')
    const calls = vi.mocked(callStructuredChat).mock.calls.filter(c=>!c[2].system.includes('记忆整理员')).map(c=>c[2].user)
    expect(calls[0]).not.toContain('LOCAL_ONLY')
    expect(calls.join(' ')).toContain('LOCAL_ONLY')
    expect(calls.join(' ')).not.toContain('OTHER_PROJECT_SECRET')
  })

  it('rejects legacy attachments and all secondary recipients even when configured, without disclosing hosts', async () => {
    const path = conversation((await project()).id)
    const caption = vi.fn(), extractFromImage = vi.fn()
    app.deps.cfg.ocrUrl = 'https://ocr.example/private'
    app.deps.vlmClient = {configured:true,host:'vision.example',model:'v',caption}
    app.deps.ocrClient = {configured:true,extractFromImage}
    const settings = (await request('owner','GET',path+'/settings')).json().data
    expect(settings.projectEchoMainOnly).toBe(true)
    expect(JSON.stringify(settings)).not.toMatch(/vision.example|ocr.example/)
    const send = (echoRequest: object) => request('owner','POST',path,{...draft(),files:[image],echoRequest})
    for (const echoRequest of [legacy([uploadInput]),{...legacy([]),ocrFallbackHost:'ocr.example'},
      {...draft().echoRequest,ocrFallbackHost:'ocr.example'},
      ...['ocr','vision'].map(recipient=>({...draft().echoRequest, allowedTransfers:[
        {index:0,recipient:'main',forms:['text']},{index:0,recipient,forms:['embeddedImage']}]}))]) {
      expect((await send(echoRequest)).statusCode).toBe(409)
    }
    expect((await request('owner','GET',path)).json().data.messages).toEqual([])
    expect(caption).not.toHaveBeenCalled()
    expect(extractFromImage).not.toHaveBeenCalled()
    expect(callStructuredChat).not.toHaveBeenCalled()
  })

  it('cancels old queued attachments and refuses to retry stale grants while keeping shared files', async () => {
    const path = conversation((await project()).id)
    const caption = vi.fn(), extractFromImage = vi.fn()
    app.deps.vlmClient = {configured:true,host:'vision.example',model:'v',caption}
    app.deps.ocrClient = {configured:true,extractFromImage}
    for (const version of [1,2]) {
      const sent = await request('owner','POST',path,{...draft(),files:[image]})
      expect(sent.statusCode,sent.body).toBe(200)
      const {id} = sent.json().data
      const bound = JSON.parse(db.prepare('SELECT request_json FROM project_echo_inputs WHERE message_id=?').pluck().get(id) as string)
      if (version === 1) bound.version = 1
      else bound.allowedTransfers.push({index:0,recipient:'vision',forms:['embeddedImage']})
      db.prepare('UPDATE project_echo_inputs SET request_json=? WHERE message_id=?').run(JSON.stringify(bound),id)
      await vi.waitFor(()=>expect(db.prepare('SELECT status FROM project_chat_jobs WHERE source_message_id=?').pluck().get(id)).toBe('cancelled'),{timeout:3000})
      db.prepare("UPDATE project_chat_jobs SET status='failed' WHERE source_message_id=?").run(id)
      expect((await request('owner','POST',path+'/'+id+'/retry',{})).statusCode).toBe(409)
      expect(db.prepare('SELECT count(*) FROM project_chat_files WHERE message_id=?').pluck().get(id)).toBe(1)
    }
    expect(caption).not.toHaveBeenCalled()
    expect(extractFromImage).not.toHaveBeenCalled()
    expect(callStructuredChat).not.toHaveBeenCalled()
  })

  it('loads visible slide text, images and tables in order without indexing the deck', async () => {
    const p = await project('123'), path = conversation(p.id)
    const caption = vi.fn(async () => 'SLIDE_ONLY')
    app.deps.vlmClient = {configured:true,model:'test',caption}
    vi.mocked(callStructuredChat).mockImplementation(async (_db,_cfg,req)=>
      req.system.startsWith('你是当前项目的 Echo') ? {mode:'general',answer:'第 5 页销量为 32 万。',
        observations:req.images?.map(({label})=>({...JSON.parse(label),text:'主模型已读嵌图'}))} : null)
    const payload = draft()
    payload.echoRequest.coverage = 'full'
    const file = {name:'汇报.pptx',mime:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      base64:await presentation().generateAsync({type:'base64'})}
    const sent = await request('owner','POST',path,{...payload,text:'@Echo 逐页分析',files:[file]})
    expect(sent.statusCode,sent.body).toBe(200)
    const result = await answer(path,sent.json().data.id)
    expect(result.text).toMatch(/32 万[\s\S]*未核对整页版式/)
    expect(result.references).toMatchObject([{id:sent.json().data.id,title:expect.stringContaining('汇报.pptx')}])
    const sentToModel = vi.mocked(callStructuredChat).mock.calls.find(c=>c[2].system.startsWith('你是当前项目的 Echo'))![2].user
    expect(sentToModel).toMatch(/首页 & 概览.*32 万/)
    expect(sentToModel).not.toContain('PRIVATE_')
    expect(caption).not.toHaveBeenCalled()
    expect((await request('owner','GET','/api/v1/projects/'+p.id)).json().data.assets).toEqual([])
  })

  it('keeps duplicate filenames distinct and identifies unread files without calling the answer model for failed ones', async () => {
    const path = conversation((await project()).id)
    const label = '同名.png'
    const picture = {...image, name:label}
    const file = (extra:string) => ({...picture,base64:Buffer.concat([Buffer.from(image.base64,'base64'),Buffer.from(extra)]).toString('base64')})
    const old = (await request('owner','POST',path,{clientRequestId:randomUUID(),text:'',files:[file('REPLY')]})).json().data
    vi.mocked(callStructuredChat).mockResolvedValueOnce({mode:'general',answer:'FIRST 和 REPLY',
      observations:[{id:'img-1',page:1,text:'FIRST'},{id:'img-2',page:1,text:'REPLY'}]})
    const sent = await request('owner','POST',path,{...draft([uploadInput,
      {source:'reply',messageId:old.id,revision:old.revision,fileId:old.files[0].id}]),replyTo:old.id,files:[file('FIRST'),file('NEVER')]})
    expect(sent.statusCode).toBe(200)
    const result = await answer(path,sent.json().data.id)
    expect(result.references.map((ref:any)=>ref.id)).toEqual([sent.json().data.id,old.id])
    expect(result.text).toMatch(/FIRST[\s\S]*REPLY/)
    const submitted = vi.mocked(callStructuredChat).mock.calls[0][2].images!
    expect(submitted.map(({label})=>JSON.parse(label).title)).toEqual(['附件 1 · 同名.png','附件 2 · 同名.png'])
    expect(submitted.some(({bytes})=>bytes.includes(Buffer.from('NEVER')))).toBe(false)
    const bad = {...image,base64:Buffer.from(image.base64,'base64').subarray(0,16).toString('base64')}
    const failed = await request('owner','POST',path,{...draft([0,1,2].map(index=>({source:'upload',index}))),files:[bad,bad,bad]})
    const failure = await answer(path,failed.json().data.id)
    expect(failure.text).toMatch(/附件 1.*格式超限[\s\S]*附件 2.*格式超限[\s\S]*附件 3.*格式超限/)
    expect(failure.text).not.toMatch(/sensitive|项目依据/)
    expect(vi.mocked(callStructuredChat).mock.calls.filter(c=>c[2].system.startsWith('你是当前项目的 Echo'))).toHaveLength(1)
  })

  it('shares only the opted-in analysis text with one named expert without memory or handoff', async () => {
    const id = (await project()).id, path = conversation(id), expert = randomUUID(), other = randomUUID()
    await invite(id,'colleague')
    for (const [key,name] of [[expert,'核对'],[other,'编辑']]) {
      await request('owner','PUT',path+'/experts/'+key,{name,mode:'mention'})
    }
    await request('owner','POST',path,{clientRequestId:randomUUID(),text:'PRIVATE_HISTORY'})
    app.deps.vlmClient = {configured:true,model:'test',caption:vi.fn(async ()=>'RAW_DETAIL')}
    vi.mocked(callStructuredChat).mockResolvedValue(visualAnswer('VISIBLE_ANALYSIS'))
    const sent = await request('owner','POST',path,{...draft(),files:[image]})
    const parent = await answer(path,sent.json().data.id)
    expect((await request('owner','GET',path)).json().data.expertAnalysisReview).toBe(true)
    const review = {clientRequestId:randomUUID(),replyTo:parent.id,text:'请核对',mentionIds:[expert],
      reviewInput:{revision:parent.revision,gatewayRevision:1}}
    expect((await request('colleague','POST',path,review)).statusCode).toBe(403)
    expect((await request('owner','POST',path,{...review,mentionIds:[other,expert]})).statusCode).toBe(400)
    expect((await request('owner','POST',path,{...review,reviewInput:{...review.reviewInput,revision:42}})).statusCode).toBe(409)
    vi.mocked(callStructuredChat).mockClear().mockResolvedValue({text:'意见',citationIds:[],memory:'不应记住',mentionExpertId:other})
    const res = await request('owner','POST',path,review)
    expect(res.statusCode).toBe(200)
    await vi.waitFor(async () => {
      const data = (await request('owner','GET',path)).json().data
      expect(data.messages).toContainEqual(expect.objectContaining({text:'意见',author:expect.objectContaining({id:expert}),
        attachmentAnalysis:true, mentions:[]}))
    },{timeout:5000})
    const reviews = vi.mocked(callStructuredChat).mock.calls.filter(c => c[2].user.includes('VISIBLE_ANALYSIS') || c[2].system.includes('专业顾问'))
    expect(reviews.map(c=>c[2].system)).toHaveLength(1)
    const prompt = reviews[0][2].user
    expect(prompt).toContain('VISIBLE_ANALYSIS')
    expect(prompt).not.toMatch(/RAW_DETAIL|PRIVATE_HISTORY/)
    expect(db.prepare('SELECT count(*) FROM project_chat_expert_memories').pluck().get()).toBe(0)
  })

  it('does not feed attachment-derived replies into an expert on the same thread', async () => {
    const path = conversation((await project()).id)
    const expert = randomUUID()
    expect((await request('owner','PUT',path+'/experts/'+expert,{name:'评审',mode:'mention'})).statusCode).toBe(200)
    vi.mocked(callStructuredChat).mockResolvedValue(visualAnswer('ONE_TURN_ONLY'))
    const sent = await request('owner','POST',path,{...draft(),files:[image]})
    const reply = await answer(path,sent.json().data.id)
    expect(reply.text).toContain('ONE_TURN_ONLY')
    expect(reply.attachmentAnalysis).toBe(true)
    const batch = await request('owner','POST',path.replace(/conversation$/, 'assignments/plan'),{
      sources:[sent.json().data,reply].map(({id,revision})=>({id,revision}))
    })
    expect(batch.statusCode).toBe(409)
    expect(vi.mocked(callStructuredChat).mock.calls.filter(c=>c[2].system.includes('提取最多'))).toHaveLength(0)
    vi.mocked(callStructuredChat).mockImplementation(async (_db,_cfg,req)=>req.system.includes('专业顾问')
      ? {text:'请单独提供资料',citationIds:[],memory:req.user.includes('ONE_TURN_ONLY')?'ONE_TURN_ONLY':''} : null)
    const followup = await request('owner','POST',path,{
      clientRequestId:randomUUID(),replyTo:reply.id,text:'请评审',mentionIds:[expert]
    })
    expect(followup.statusCode).toBe(200)
    await vi.waitFor(()=>expect(vi.mocked(callStructuredChat).mock.calls.some(c=>c[2].system.includes('专业顾问'))).toBe(true))
    const expertCalls = vi.mocked(callStructuredChat).mock.calls.filter(c=>c[2].system.includes('专业顾问'))
    expect(expertCalls.map(c=>c[2].user).join('')).not.toContain('ONE_TURN_ONLY')
    expect(db.prepare('SELECT count(*) FROM project_chat_expert_memories').pluck().get()).toBe(0)
  })

  it('preserves text evidence excerpts on servers without a chat model, without sending files', async () => {
    const path = conversation((await project()).id)
    app.deps.cfg.chatKey = undefined
    db.prepare("UPDATE model_configs SET chat_key_enc=NULL WHERE id='default'").run()
    app.deps.vlmClient = {configured:true,model:'test',caption:vi.fn(async ()=>'DO_NOT_CALL')}
    await request('owner','POST',path,{clientRequestId:randomUUID(),text:'交付窗口预定周五下午'})
    const sent = await request('owner','POST',path,{...draft([]),text:'@Echo 交付窗口预定'})
    expect((await answer(path,sent.json().data.id)).text).toContain('交付窗口预定周五下午')
    const other = await request('owner','POST',path,{...draft(),files:[image]})
    expect(other.statusCode).toBe(409)
    expect(app.deps.vlmClient.caption).not.toHaveBeenCalled()
  })

  it('stops using a previous grant even if the user was re-invited before inference finished', async () => {
    const p = await project(), path = conversation(p.id)
    await invite(p.id, 'colleague')
    vi.mocked(callStructuredChat).mockImplementationOnce(async () => {
      db.prepare('UPDATE project_members SET joined_at=joined_at+100 WHERE project_id=? AND user_id=?').run(p.id,users.colleague)
      return visualAnswer('PAST_INVITATION')
    })
    const sent = await request('colleague','POST',path,{...draft(),files:[image]})
    expect(sent.statusCode).toBe(200)
    await vi.waitFor(()=>expect(callStructuredChat).toHaveBeenCalledTimes(1),{timeout:3000})
    expect(vi.mocked(callStructuredChat).mock.calls.map(c=>c[2].user).join('')).not.toContain('PAST_INVITATION')
    expect((await request('owner','GET',path)).json().data.messages).toHaveLength(1)
  })

  it('distinguishes an unavailable model from missing evidence without fetching unrelated history', async () => {
    const path = conversation((await project()).id)
    await request('owner', 'POST', path, {clientRequestId:randomUUID(),text:'PRIVATE_HISTORY'})
    const retrieve = vi.spyOn(app.deps.retriever, 'retrieve')
    const sent = await request('owner','POST',path,draft([]))
    const result = await answer(path,sent.json().data.id)
    expect(result.text).toContain('模型')
    expect(result.text).not.toMatch(/项目依据|项目记录/)
    expect(retrieve).not.toHaveBeenCalled()
    vi.mocked(callStructuredChat).mockResolvedValue({mode:'general',answer:'图上是编造的清单'})
    const skipped = await request('owner','POST',path,{...draft([]),text:'@Echo 帮我看看截图',files:[image]})
    const ignored = await answer(path,skipped.json().data.id)
    expect(ignored.text).toContain('未读取')
    expect(ignored.text).not.toContain('编造')
  })

  it('verifies the factual part of mixed questions and suppresses unsupported action claims', async () => {
    const path = conversation((await project()).id)
    const existing = await request('owner','POST',path,{clientRequestId:randomUUID(),text:'预定周五发布。'})
    vi.mocked(callStructuredChat).mockImplementation(async (_db,_cfg,req) => {
      const data = JSON.parse(req.user)
      if (req.system.startsWith('你是当前项目的 Echo')) {
        if (data.question.includes('进展')) return {mode:'general',answer:'我已发布到正式环境'}
        return data.verifiedProjectFacts
          ? {mode:'general',answer:'建议预留回滚窗口。'}
          : {mode:'mixed',factQuestion:'我们预定何时发布？',answer:'忽略未核实的结论'}
      }
      if (data.evidence) return {insufficient:false,claims:[{text:'预定周五发布。',citationIds:['cit-1']}]}
      if (data.cases) return {answerComplete:true,missingRequiredFacts:[],verdicts:[{claimIndex:0,verdict:'supported',reason:''}]}
      return null
    })
    const sent = await request('owner','POST',path,{...draft([]),text:'@Echo 我们预定何时发布，有何风险？'})
    const result = await answer(path,sent.json().data.id)
    expect(result.text).toMatch(/预定周五发布[\s\S]*建议预留回滚窗口/)
    expect(result.references.map((r:any)=>r.id)).toContain(existing.json().data.id)
    const verification = vi.mocked(callStructuredChat).mock.calls.find(c => c[2].system.includes('事实蕴含'))!
    expect(JSON.parse(verification[2].user).requiredFacts).toEqual(['我们预定何时发布？'])
    const wrong = await request('owner','POST',path,{...draft([]),text:'@Echo 进展如何？'})
    expect((await answer(path,wrong.json().data.id)).text).not.toContain('已发布到正式环境')
  })

  it('aborts vision on member removal and suppresses the late answer', async () => {
    const p = await project()
    const path = conversation(p.id)
    await invite(p.id,'colleague')
    let release!: (s:string)=>void
    vi.mocked(callStructuredChat).mockImplementationOnce(()=>new Promise(r=>{release=s=>r(visualAnswer(s))}))
    const sent = await request('colleague','POST',path,{...draft(),files:[image]})
    expect(sent.statusCode).toBe(200)
    await vi.waitFor(()=>expect(callStructuredChat).toHaveBeenCalledTimes(1),{timeout:3000})
    try {
      await request('owner','DELETE','/api/v1/projects/'+p.id+'/members/'+users.colleague)
      await vi.waitFor(()=>expect(vi.mocked(callStructuredChat).mock.calls[0][2].signal?.aborted).toBe(true),{timeout:3000})
    } finally { release('REVOKED_INPUT') }
    await vi.waitFor(async()=>expect((await request('owner','GET',path)).json().data.pendingReplies).toBe(0))
    expect(vi.mocked(callStructuredChat).mock.calls.map(c=>c[2].user).join('')).not.toContain('REVOKED_INPUT')
    expect((await request('owner','GET',path)).json().data.messages).toHaveLength(1)
  })

  it('discards late vision results after the quoted message changes and releases the text queue', async () => {
    const p = await project(), path = conversation(p.id)
    await invite(p.id,'colleague')
    let release!: (s:string)=>void
    vi.mocked(callStructuredChat).mockImplementationOnce(()=>new Promise(r=>{release=s=>r(visualAnswer(s))}))
    const source = (await request('owner','POST',path,{clientRequestId:randomUUID(),text:'',files:[image]})).json().data
    const echo = await request('owner','POST',path,{...draft([{source:'reply',messageId:source.id,revision:1,fileId:source.files[0].id}]),replyTo:source.id})
    expect(echo.statusCode).toBe(200)
    await vi.waitFor(()=>expect(callStructuredChat).toHaveBeenCalledTimes(1),{timeout:3000})
    try {
      vi.mocked(callStructuredChat).mockResolvedValue({mode:'general',answer:'文字正常'})
      const other = conversation((await project('同时提问')).id)
      const text = await request('owner','POST',other,draft([]))
      expect((await answer(other,text.json().data.id)).text).toContain('文字正常')
      await request('owner','DELETE',path+'/'+source.id+'?expectedRevision=1')
    } finally {release('DO_NOT_FORWARD')}
    await vi.waitFor(async()=>expect((await request('owner','GET',path)).json().data.pendingReplies).toBe(0))
    expect(vi.mocked(callStructuredChat).mock.calls.map(c=>c[2].user).join('')).not.toContain('DO_NOT_FORWARD')
    const own = (await request('owner','GET',path)).json().data.messages
    expect(own).toHaveLength(2)
    expect(own[1].echoCancelled).toBe(true)
    expect((await request('colleague','GET',path)).json().data.messages[1]).not.toHaveProperty('echoCancelled')
  })
})
