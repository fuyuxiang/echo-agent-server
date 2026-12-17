import ExcelJS from 'exceljs'
import { hashPassword } from '../crypto.js'
import { createGroup } from '../dao/groups.js'
import { createUserWithPasswordHash, findById, type UserRow } from '../dao/users.js'
import type { DB } from '../db/index.js'

export const MEMBER_IMPORT_BYTES = 5 * 1024 * 1024
const MAX_NEW_MEMBERS = 1000
const HEADERS = ['部门', '姓名', '姓名全拼']
const usernameKey = (username: string) => username.replace(/[A-Z]/g, letter => letter.toLowerCase())

type ImportedMember = { username: string; displayName: string; location: string; departments: Set<string> }
type ExistingMember = Pick<UserRow, 'id' | 'username' | 'displayName' | 'departmentId'>

export class MemberImportError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

function cellText(cell: ExcelJS.Cell): string | undefined {
  const value = cell.isMerged ? cell.master : cell
  if (value.type === ExcelJS.ValueType.Null) return ''
  if (typeof value.value === 'string' || value.type === ExcelJS.ValueType.RichText) return value.text.trim()
  if (value.type === ExcelJS.ValueType.Formula && typeof value.result === 'string') return value.result.trim()
  return undefined
}

async function readMembers(bytes: Buffer) {
  const workbook = new ExcelJS.Workbook()
  try {
    await workbook.xlsx.load(bytes as unknown as ArrayBuffer)
  } catch {
    throw new MemberImportError('无法读取 Excel 文件，请检查是否为有效的 .xlsx 文件')
  }

  const members = new Map<string, ImportedMember>()
  let rows = 0
  for (const sheet of workbook.worksheets) {
    if (sheet.state !== 'visible') continue
    let first = true
    sheet.eachRow((row, rowNumber) => {
      const values = HEADERS.map((_, index) => cellText(row.getCell(index + 1)))
      if (values.every(value => value === '')) return
      const isHeader = first && values.every((value, index) => value === HEADERS[index])
      first = false
      if (isHeader) return
      rows++

      const location = `「${sheet.name}」第 ${rowNumber} 行`
      const [department, displayName, username] = values
      if (!department || !displayName || !username) {
        throw new MemberImportError(`${location}的部门、姓名、姓名全拼均须填写为文本`)
      }
      if (department.length > 64 || username.length < 2 || username.length > 64 || /[\u0000-\u001f\u007f]/.test(username)) {
        throw new MemberImportError(`${location}的部门名须在 64 字以内，姓名全拼须为 2 至 64 个字符且不含控制字符`)
      }
      const key = usernameKey(username)
      const member = members.get(key)
      if (member && member.displayName !== displayName) {
        throw new MemberImportError(`${member.location}与${location}的姓名全拼「${username}」相同，但姓名不同`, 409)
      }
      if (member) member.departments.add(department)
      else members.set(key, { username, displayName, location, departments: new Set([department]) })
    })
  }
  if (!rows) throw new MemberImportError('Excel 中没有可导入的成员数据')
  return { members, rows }
}

export async function importMembers(db: DB, bytes: Buffer, actorId: string) {
  const { members, rows } = await readMembers(bytes)
  const findUsers = db.prepare(`SELECT id, username, display_name AS displayName, department_id AS departmentId
    FROM users WHERE deleted_at IS NULL AND username = ? COLLATE NOCASE LIMIT 2`)
  const matchMember = (member: ImportedMember): ExistingMember | undefined => {
    const matches = findUsers.all(member.username) as ExistingMember[]
    if (matches.length > 1) {
      throw new MemberImportError(`${member.location}的姓名全拼「${member.username}」对应多个现有用户名`, 409)
    }
    const user = matches[0]
    if (user && user.displayName.trim() !== member.displayName) {
      throw new MemberImportError(`${member.location}的姓名「${member.displayName}」与现有账号「${user.username}」的显示名「${user.displayName}」不一致`, 409)
    }
    return user
  }

  // 密码哈希在写事务之外计算。落库前重新核对账号，避免并发导入覆盖主归属或密码。
  const newMembers = [...members].filter(([, member]) => !matchMember(member))
  if (newMembers.length > MAX_NEW_MEMBERS) {
    throw new MemberImportError(`单次最多新建 ${MAX_NEW_MEMBERS} 位成员，请拆分文件后重试`)
  }
  const hashes = new Map<string, string>()
  for (let start = 0; start < newMembers.length; start += 2) {
    await Promise.all(newMembers.slice(start, start + 2).map(async ([key, { username }]) => {
      hashes.set(key, await hashPassword(`${username}@Bonc`))
    }))
  }

  return db.transaction(() => {
    const actor = findById(db, actorId)
    if (actor?.role !== 'admin' || actor.status !== 'active') throw new MemberImportError('权限不足', 403)

    const groupIds = new Map<string, string>()
    const findGroup = db.prepare('SELECT id FROM groups WHERE name = ?').pluck()
    const addGroup = db.prepare('INSERT INTO user_groups (user_id, group_id) VALUES (?,?) ON CONFLICT DO NOTHING')
    const setDepartment = db.prepare('UPDATE users SET department_id = ? WHERE id = ? AND department_id IS NULL')
    const result = { rows, createdMembers: 0, updatedMembers: 0, unchangedMembers: 0, createdGroups: 0 }

    for (const [key, member] of members) {
      const user = matchMember(member)
      const departments = [...member.departments].map(name => {
        const cached = groupIds.get(name)
        if (cached) return cached
        let id = findGroup.get(name) as string | undefined
        if (!id) {
          id = createGroup(db, { name }).id
          result.createdGroups++
        }
        groupIds.set(name, id)
        return id
      })

      if (!user) {
        const hash = hashes.get(key)
        if (!hash) throw new MemberImportError(`${member.location}的账号在导入期间发生变化，请重新导入`, 409)
        createUserWithPasswordHash(db, {
          username: member.username, displayName: member.displayName,
          departmentId: departments[0], groupIds: departments,
        }, hash)
        result.createdMembers++
        continue
      }

      let changes = user.departmentId === null ? setDepartment.run(departments[0], user.id).changes : 0
      // 新增的分组权限由 v_user_scopes 实时计算，已登录成员可继续使用原会话。
      for (const id of departments) changes += addGroup.run(user.id, id).changes
      if (changes) result.updatedMembers++
      else result.unchangedMembers++
    }
    return result
  }).immediate()
}
