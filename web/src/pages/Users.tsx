import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useEffect, useState, useCallback } from 'react'
import {
  Table, Button, Modal, Form, Input, Select, Tag, Space, Switch, message,
  Popconfirm, Tooltip,
} from 'antd'
import { PlusOutlined, KeyOutlined, DisconnectOutlined, UploadOutlined } from '@ant-design/icons'
import DataPanel from '../components/DataPanel'
import MemberImportModal from '../components/MemberImportModal'
import { RefreshButton, RemoteError } from '../components/PageFeedback'
import { useRemote } from '../hooks/useRemote'
import * as api from '../api'
import type { User, Group, Role } from '../types'
import { fmtRelative } from '../utils/format'
import { getUser } from '../store/auth'

const ROLE_META: Record<Role, { color: string; label: string; hint: string }> = {
  admin: { color: 'red', label: '管理员', hint: '可登录此后台，配置服务、管理成员与知识' },
  curator: { color: 'orange', label: '知识维护', hint: '客户端知识维护权限，不可登录此后台' },
  member: { color: 'default', label: '成员', hint: '使用桌面端检索与提交知识，不可登录此后台' },
}

const CLEARANCE = [
  { value: 0, label: '组织内公开' },
  { value: 1, label: '内部' },
  { value: 2, label: '机密' },
]

export default function Users() {
  const nav=useNavigate()
  const [search] = useSearchParams()
  const [keyword, setKeyword] = useState('')
  const [status, setStatus] = useState<string | undefined>(search.get('status') ?? undefined)
  const [department, setDepartment] = useState<string>()
  const [error, setError] = useState('')
  const [users, setUsers] = useState<User[]>([])
  const [groups, setGroups] = useState<Group[]>([])
  const [loading, setLoading] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [editing, setEditing] = useState<User | null>(null)
  const me = getUser()

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [u, g] = await Promise.all([api.listUsers(), api.listGroups()])
      setUsers(u)
      setGroups(g)
    } catch {
      setError('请检查服务连接后重试。')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const resetPassword = (u: User): void => {
    let pw = ''
    Modal.confirm({
      title: `重置 ${u.displayName} 的密码`,
      content: (
        <>
          <p style={{ color: 'var(--echo-text-muted)', fontSize: 13 }}>
            重置后该用户的所有登录会话立即失效,需用新密码重新登录。
          </p>
          <Input.Password placeholder="新密码,至少 8 位" onChange={(e) => { pw = e.target.value }} />
        </>
      ),
      onOk: async () => {
        if (pw.length < 8) {
          message.error('密码至少 8 位')
          return Promise.reject(new Error('too short'))
        }
        await api.resetPassword(u.id, pw)
        message.success('已重置,该用户需重新登录')
      },
    })
  }

  const columns = [
    {
      title: '用户',
      render: (_: unknown, r: User) => (
        <Space direction="vertical" size={0}>
          <span>
            <Link to={`/users/${r.id}`}>{r.displayName}</Link>
            {r.id === me?.id && <Tag style={{ marginLeft: 6 }}>我</Tag>}
          </span>
          <span style={{ fontSize: 12, color: 'var(--echo-text-muted)' }}>{r.username}</span>
        </Space>
      ),
    },
    {
      title: '角色',
      dataIndex: 'role',
      width: 110,
      render: (r: Role) => (
        <Tooltip title={ROLE_META[r].hint}>
          <Tag color={ROLE_META[r].color}>{ROLE_META[r].label}</Tag>
        </Tooltip>
      ),
    },
    {
      title: '密级权限',
      dataIndex: 'clearance',
      width: 112,
      render: (c: number) => CLEARANCE.find((x) => x.value === c)?.label ?? c,
    },
    {
      title: '所属分组',
      dataIndex: 'groups',
      render: (gs: { id: string; name: string }[]) =>
        gs?.length ? gs.map((g) => <Tag key={g.id}>{g.name}</Tag>) : <span style={{ color: 'var(--echo-text-muted)' }}>未分组</span>,
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 98,
      render: (s: string) =>
        s === 'active' ? <Tag color="success">正常</Tag> : <Tag>已禁用</Tag>,
    },
    { title: '最近联系', dataIndex: 'lastSeenAt', width: 120, render: fmtRelative },
    {
      title: '操作',
      width: 270,
      render: (_: unknown, r: User) => (
        <Space size={4}>
          <Button size="small" type="link" onClick={() => setEditing(r)}>编辑</Button>
          <Button size="small" type="link" icon={<KeyOutlined />} onClick={() => resetPassword(r)}>
            重置密码
          </Button>
          <Tooltip title="强制该用户全部设备下线。离职或凭证泄露时用">
            <Popconfirm
              title="强制下线?"
              onConfirm={async () => {
                await api.revokeSessions(r.id)
                message.success('已强制下线')
                void load()
              }}
            >
              <Button size="small" type="link" danger aria-label={`强制 ${r.displayName} 下线`} icon={<DisconnectOutlined />} />
            </Popconfirm>
          </Tooltip>
          <DeleteMemberButton user={r} compact onDeleted={() => {
            setUsers(current => current.filter(user => user.id !== r.id))
            void load()
          }} />
        </Space>
      ),
    },
  ]

  return (
    <div className="echo-stack">
      <RemoteError error={error} title="成员列表加载失败" reload={() => void load()} />
      <DataPanel toolbar={<div className="echo-section-top"><Space wrap>
        <Input.Search allowClear placeholder="搜索姓名或用户名" style={{width:240}} onSearch={setKeyword}/>
        <Select allowClear placeholder="全部部门" style={{width:170}} value={department} onChange={setDepartment} options={groups.map(g=>({value:g.id,label:g.name}))}/>
        <Select allowClear placeholder="全部状态" style={{width:130}} value={status} onChange={setStatus} options={[{value:'active',label:'启用'},{value:'disabled',label:'禁用'}]}/>
        <RefreshButton reload={() => void load()} loading={loading} />
      </Space>
      <Space wrap>
        <Button icon={<UploadOutlined />} onClick={() => setImportOpen(true)}>导入成员</Button>
        <Button type="primary" icon={<PlusOutlined />} onClick={() => setCreateOpen(true)}>新建成员</Button>
      </Space>
      </div>}>
      <Table locale={{ emptyText: error ? '列表加载失败' : '暂无符合条件的成员' }} scroll={{ x: 960 }} rowKey="id" loading={loading} columns={columns} dataSource={users.filter(u=>(!keyword||`${u.displayName} ${u.username}`.toLowerCase().includes(keyword.toLowerCase()))&&(!status||u.status===status)&&(!department||u.departmentId===department))} pagination={{pageSize:20,showTotal:n=>`共 ${n} 位成员`}} />

      </DataPanel>
      {importOpen && <MemberImportModal onClose={() => setImportOpen(false)} onImported={() => void load()} />}
      <CreateModal
        open={createOpen}
        groups={groups}
        onClose={() => setCreateOpen(false)}
        onDone={(user) => { setCreateOpen(false); void load();if(user)nav(`/users/${user.id}?welcome=1`) }}
      />
      <EditModal
        user={editing}
        groups={groups}
        isSelf={editing?.id === me?.id}
        onClose={() => setEditing(null)}
        onDone={() => { setEditing(null); void load() }}
      />
    </div>
  )
}

export function DeleteMemberButton({ user, compact, onDeleted }: {
  user: User
  compact?: boolean
  onDeleted: () => void
}) {
  const [open, setOpen] = useState(false)
  const me = getUser()
  if (me?.role !== 'admin' || user.id === me.id) return null

  return <>
    <Button danger type={compact ? 'link' : 'default'} size={compact ? 'small' : 'middle'}
      aria-label={compact ? `删除成员 ${user.username}` : '删除成员'} onClick={() => setOpen(true)}>
      {compact ? '删除' : '删除成员'}
    </Button>
    {open && <DeleteMemberModal key={user.id} user={user} actorId={me.id} onClose={() => setOpen(false)} onDeleted={onDeleted} />}
  </>
}

function DeleteMemberModal({ user, actorId, onClose, onDeleted }: {
  user: User
  actorId: string
  onClose: () => void
  onDeleted: () => void
}) {
  const { data, loading, error, reload } = useRemote(() => api.previewUserDeletion(user.id), [user.id])
  const [successor, setSuccessor] = useState<string>()
  const [deleting, setDeleting] = useState(false)
  const count = data?.ownedProjectCount ?? 0
  const ready = !loading && !error && !!data && (!count || !!successor)

  const remove = async () => {
    if (!ready || deleting) return
    setDeleting(true)
    try {
      if (count && successor) {
        await api.deleteUser(user.id, { transferToUserId: successor, projectVersion: data.projectVersion })
      } else {
        await api.deleteUser(user.id)
      }
    } catch {
      // 拦截器已提示原因。重新核对项目和接手人，避免按过期信息重试。
      setSuccessor(undefined)
      setDeleting(false)
      void reload()
      return
    }
    message.success(count ? `已交接 ${count} 个协作项目并删除成员` : '已删除组织成员')
    onClose()
    onDeleted()
  }

  return (
    <Modal
      open title="删除组织成员？" okText={count ? '交接并删除' : '确认删除'} cancelText="取消"
      okButtonProps={{ danger: true, disabled: !ready }} cancelButtonProps={{ disabled: deleting, autoFocus: true }}
      confirmLoading={deleting} maskClosable={false} closable={!deleting} keyboard={!deleting}
      onOk={remove} onCancel={onClose}
    >
      <p style={{ overflowWrap: 'anywhere' }}>将从组织中删除 <strong>{user.displayName}（{user.username}）</strong>，并移出所有协作项目。所有登录会话和访问密钥将立即失效，个人和密钥配额将被清除。</p>
      {loading && <p role="status">正在核对协作项目…</p>}
      <RemoteError title="无法核对协作项目" error={error && '请重新加载后再确认删除。'} reload={() => void reload()} />
      {!loading && !error && count > 0 && <>
        <p><strong>该成员负责 {count} 个协作项目</strong>。请选择一位接手人，接手人将成为这些项目的负责人，获得项目管理权限。项目和历史记录会保留，个人空间不会移交。</p>
        <Select
          aria-label="项目接手人" placeholder="选择项目接手人，可搜索姓名或用户名" style={{ width: '100%' }}
          showSearch optionFilterProp="label" value={successor} onChange={setSuccessor} disabled={deleting}
          options={data?.candidates.map(u => ({
            value: u.id, label: `${u.displayName}（${u.username}）${u.id === actorId ? ' · 我' : ''}`,
          }))}
        />
      </>}
      <p>历史贡献、用量和审计记录会保留。删除后无法恢复账号，同名新账号不会继承原有数据和权限。</p>
    </Modal>
  )
}

function CreateModal({
  open, groups, onClose, onDone,
}: {
  open: boolean
  groups: Group[]
  onClose: () => void
  onDone: (user?:User) => void
}): JSX.Element {
  const [form] = Form.useForm()
  const [busy, setBusy] = useState(false)

  return (
    <Modal
      open={open}
      title="新建成员"
      onCancel={onClose}
      confirmLoading={busy}
      destroyOnHidden
      onOk={async () => {
        const v = await form.validateFields()
        setBusy(true)
        try {
          const created=await api.createUser(v)
          message.success('已创建')
          form.resetFields()
          onDone(created)
        } finally {
          setBusy(false)
        }
      }}
    >
      <Form form={form} layout="vertical" initialValues={{ role: 'member', clearance: 0 }}>
        <Form.Item
          name="username"
          label="用户名"
          rules={[{ required: true, min: 2, message: '至少 2 个字符' }]}
        >
          <Input autoComplete="off" />
        </Form.Item>
        <Form.Item name="displayName" label="显示名" extra="留空则用用户名">
          <Input />
        </Form.Item>
        <Form.Item
          name="password"
          label="初始密码"
          rules={[{ required: true, min: 8, message: '至少 8 位' }]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item name="role" label="角色">
          <Select
            options={(Object.keys(ROLE_META) as Role[]).map((r) => ({
              value: r,
              label: `${ROLE_META[r].label} — ${ROLE_META[r].hint}`,
            }))}
          />
        </Form.Item>
        <Form.Item
          name="clearance"
          label="密级权限"
          extra="只能检索到不高于此级别的文档"
        >
          <Select options={CLEARANCE} />
        </Form.Item>
        <Form.Item name="departmentId" label="主归属部门" extra="用于新调用的用量归属，历史统计保留原部门。"><Select allowClear options={groups.map(g=>({value:g.id,label:g.name}))}/></Form.Item>
        <Form.Item name="groupIds" label="知识访问分组" extra="决定能看到哪些团队的知识">
          <Select
            mode="multiple"
            allowClear
            options={groups.map((g) => ({ value: g.id, label: g.name }))}
          />
        </Form.Item>
      </Form>
    </Modal>
  )
}

export function EditModal({
  user, groups, isSelf, onClose, onDone,
}: {
  user: User | null
  groups: Group[]
  isSelf: boolean
  onClose: () => void
  onDone: () => void
}): JSX.Element {
  const [form] = Form.useForm()

  useEffect(() => {
    if (!user) return
    form.setFieldsValue({
      displayName: user.displayName,
      email: user.email,
      role: user.role,
      clearance: user.clearance,
      status: user.status === 'active',
      departmentId: user.departmentId,
      groupIds: user.groups?.map((g) => g.id) ?? [],
    })
  }, [user, form])

  return (
    <Modal
      open={!!user}
      title={`编辑 ${user?.displayName ?? ''}`}
      onCancel={onClose}
      destroyOnHidden
      onOk={async () => {
        const v = await form.validateFields()
        await api.updateUser(user!.id, {
          displayName: v.displayName,
          email: v.email || null,
          role: v.role,
          clearance: v.clearance,
          status: v.status ? 'active' : 'disabled',
          departmentId: v.departmentId ?? null,
          groupIds: v.groupIds,
        })
        message.success('已保存。权限变更会让该用户当前会话立即失效')
        onDone()
      }}
    >
      <Form form={form} layout="vertical">
        <Form.Item name="displayName" label="显示名" rules={[{ required: true }]}>
          <Input />
        </Form.Item>
        <Form.Item name="email" label="邮箱">
          <Input />
        </Form.Item>
        <Form.Item
          name="role"
          label="角色"
          extra={isSelf ? '不能修改自己的角色,避免把最后一个管理员锁在外面' : undefined}
        >
          <Select
            disabled={isSelf}
            options={(Object.keys(ROLE_META) as Role[]).map((r) => ({
              value: r,
              label: ROLE_META[r].label,
            }))}
          />
        </Form.Item>
        <Form.Item name="clearance" label="密级权限">
          <Select options={CLEARANCE} />
        </Form.Item>
        <Form.Item name="departmentId" label="主归属部门" extra="用于新调用的用量归属，历史统计保留原部门。"><Select allowClear options={groups.map(g=>({value:g.id,label:g.name}))}/></Form.Item>
        <Form.Item name="groupIds" label="知识访问分组">
          <Select
            mode="multiple"
            allowClear
            options={groups.map((g) => ({ value: g.id, label: g.name }))}
          />
        </Form.Item>
        <Form.Item
          name="status"
          label="账号状态"
          valuePropName="checked"
          extra={isSelf ? '不能禁用自己' : '禁用后该用户立即失去全部可见性'}
        >
          <Switch checkedChildren="正常" unCheckedChildren="禁用" disabled={isSelf} />
        </Form.Item>
      </Form>
    </Modal>
  )
}
