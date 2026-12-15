import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { Credentials, Usage } from './Operations'
import Workspace from './Workspace'
import Jobs from './Jobs'
import * as ops from '../api/operations'
import { clearAuth, saveAuth } from '../store/auth'
vi.mock('../api/operations',()=>({getKeys:vi.fn(),createKey:vi.fn(),getWorkspace:vi.fn(),getUsage:vi.fn(),getJobs:vi.fn(),retryJob:vi.fn()}))
vi.mock('../api',()=>({listUsers:vi.fn(async()=>[]),listGroups:vi.fn(async()=>[])}))
beforeEach(()=>{
 vi.resetAllMocks();clearAuth();saveAuth({accessToken:'test',refreshToken:'test',user:{id:'u',username:'admin',displayName:'管理员',role:'admin',clearance:0,groups:[],scopes:[]}})
})
describe('new administration workflows',()=>{
 it('shows a recoverable loading error and can retry without losing the page',async()=>{
  vi.mocked(ops.getKeys).mockRejectedValueOnce(new Error('临时离线')).mockResolvedValueOnce({items:[],baseUrl:'https://server/api/v1/llm/v1'})
  render(<Credentials/>);expect(await screen.findByText('暂时无法加载')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:/重\s*试/}))
  expect(await screen.findByText('https://server/api/v1/llm/v1')).toBeInTheDocument()
  await waitFor(()=>expect(screen.queryByText('暂时无法加载')).not.toBeInTheDocument())
 })
 it('requires an explicit recipient instead of silently assigning a key to the administrator',async()=>{
  vi.mocked(ops.getKeys).mockResolvedValue({items:[],baseUrl:'https://server/api/v1/llm/v1'})
  render(<Credentials/>);fireEvent.click(await screen.findByRole('button',{name:/创建密钥/}))
  expect(screen.getByText('分配给用户')).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('用途名称'),{target:{value:'研发设备'}})
  fireEvent.click(screen.getByRole('button',{name:/确\s*定|OK/}))
  expect(await screen.findByText('请选择密钥所属用户')).toBeInTheDocument()
  expect(ops.createKey).not.toHaveBeenCalled()
  expect(screen.getByLabelText('用途名称')).toBeInTheDocument()
 })
 it('shows actual usage and unresolved accounting separately for the organization',async()=>{
  vi.mocked(ops.getUsage).mockResolvedValue({summary:{totalTokens:1234,inputTokens:1000,outputTokens:234,calls:2,unsettled:1},costs:[],rankings:[{userId:'u',username:'member',displayName:'成员',totalTokens:1234,inputTokens:1000,outputTokens:234,calls:2,unsettled:1}],departments:[],sources:[],trend:[],items:[],updatedAt:Date.now()})
  render(<MemoryRouter><Usage/></MemoryRouter>);expect(await screen.findByText('未完整结算')).toBeInTheDocument()
  expect(screen.getByText('全部用户')).toBeInTheDocument()
  expect(screen.getByText('尚无可估算费用',{exact:false})).toBeInTheDocument()
 })
 it('shows the backend processing stage and failure reason before retry',async()=>{
  vi.mocked(ops.getJobs).mockResolvedValue({total:1,items:[
    {id:'job',docId:'doc',title:'知识原件',stage:'embed',state:'failed',attempts:1,lastError:'索引服务异常',updatedAt:Date.now()},
  ]})
  vi.mocked(ops.retryJob).mockResolvedValue({})
  render(<MemoryRouter initialEntries={['/jobs?state=failed']}><Jobs/></MemoryRouter>)
  expect(await screen.findByRole('link',{name:'知识原件'})).toHaveAttribute('href','/documents?docId=doc')
  expect(screen.getByText('索引')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:/详\s*情/}))
  expect(screen.getByText('最近一次错误')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:'重试任务'}))
  await waitFor(()=>expect(ops.retryJob).toHaveBeenCalledWith('job'))
 })
 const workspace = {
  documents: { ready: 0 }, memories: { total: 0, expired: 0 }, recent: [],
  operations: { activeUsers: 2, isolated: 0, failedJobs: 0, unsettledCalls: 0, safetyPending: 6, safetyFailed: 0, openMaintenance: 4 },
 }
 const quality = { windowDays: 30, total: 0, answered: 0, feedback: 0, negative: 0, cited: { answers: 0, documents: 0 } }
 it('shows knowledge use, coverage and daily counts with feedback as the negative rate denominator', async () => {
  vi.mocked(ops.getWorkspace).mockResolvedValue({ ...workspace, quality: {
   ...quality, total: 40, answered: 35, feedback: 10, negative: 1, cited: { answers: 26, documents: 7 },
   trend: Array.from({ length: 30 }, (_, i) => ({
    day: `2026-11-${String(i + 1).padStart(2, '0')}`, total: i < 20 ? 2 : 0, answered: i < 15 ? 2 : i < 20 ? 1 : 0,
   })),
  } })
  render(<MemoryRouter><Workspace/></MemoryRouter>)
  expect(await screen.findByRole('region', { name: '知识问答' })).toBeVisible()
  expect(screen.getByText('87.5%')).toBeVisible()
  expect(screen.getByText('5 次未解答')).toBeVisible()
  expect(screen.getByText('涉及 26 次问答')).toBeVisible()
  expect(screen.getByText('10.0%')).toBeVisible()
  expect(screen.getByText('10 条反馈 · 覆盖 25.0%')).toBeVisible()
  const day = screen.getByLabelText('2026-11-16 提问 2 次，已解答 1 次，未解答 1 次')
  fireEvent.keyDown(day, { key: 'ArrowLeft' })
  expect(screen.getByLabelText('2026-11-15 提问 2 次，已解答 2 次，未解答 0 次')).toHaveFocus()
  expect(screen.queryByText('知识维护事项')).not.toBeInTheDocument()
  expect(document.querySelector('a[href^="/quality"]')).toBeNull()
 })
 it('does not interpret absent feedback as a zero negative rate', async () => {
  vi.mocked(ops.getWorkspace).mockResolvedValue({ ...workspace, quality: { ...quality, total: 3, answered: 2 } })
  render(<MemoryRouter><Workspace/></MemoryRouter>)
  expect(await screen.findByText('暂无反馈')).toBeVisible()
  expect(screen.getByText('样本较少，仅供参考')).toBeVisible()
  expect(screen.getByText('—')).toBeVisible()
  expect(screen.queryByText('0.0%')).not.toBeInTheDocument()
 })
 it('shows automatic safety work without a human approval task',async()=>{
  vi.mocked(ops.getWorkspace).mockResolvedValue({ ...workspace, quality })
  render(<MemoryRouter><Workspace/></MemoryRouter>)
  expect((await screen.findAllByText('6')).length).toBeGreaterThan(0)
  expect(screen.getByText('暂无问答记录')).toBeVisible()
  expect(screen.queryByRole('region', { name: '知识问答' })).not.toBeInTheDocument()
  expect(screen.queryByText('知识维护事项')).not.toBeInTheDocument()
  expect(screen.queryByText('待办审核')).not.toBeInTheDocument()
  expect(screen.queryByText('我的提交')).not.toBeInTheDocument()
  expect(screen.queryByText('通知中心')).not.toBeInTheDocument()
  expect(screen.getByText('当前没有需要人工处理的事项')).toBeInTheDocument()
  expect(screen.queryByText('文档处理失败')).not.toBeInTheDocument()
 })
})
