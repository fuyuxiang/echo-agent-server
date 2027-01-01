import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FsStorage } from '../../src/kb/storage/index.js'

describe('filesystem storage', () => {
  let root: string
  let storage: FsStorage
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kb-fs-'))
    storage = new FsStorage(root)
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('stores a document under a generated key and preserves its bytes when publishing', async () => {
    const bytes = Buffer.from('hello world')
    const quarantined = await storage.put(bytes, '.TXT', 'quarantine/documents')
    expect(quarantined).toMatch(/^quarantine\/documents\/[a-f0-9]{2}\/[a-f0-9-]{36}\.txt$/)
    expect(storage.pathOf(quarantined)).toBe(join(root, quarantined))
    expect(await storage.get(quarantined)).toEqual(bytes)

    const published = await storage.move(quarantined, 'published/documents')
    expect(published).toBe(quarantined.replace('quarantine/', 'published/'))
    await expect(storage.get(quarantined)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await storage.get(published)).toEqual(bytes)
    await storage.delete(published)
    await expect(storage.delete(published)).resolves.toBeUndefined()
    await expect(storage.get(published)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects keys outside the storage root and extensions containing path separators', async () => {
    await expect(storage.get('../outside.txt')).rejects.toThrow('存储键越界')
    await expect(storage.put(Buffer.from('x'), '../txt')).rejects.toThrow('非法扩展名')
  })
})
