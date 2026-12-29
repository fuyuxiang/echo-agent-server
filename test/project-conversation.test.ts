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
