import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { Credentials, Usage } from './Operations'
import Workspace from './Workspace'
import Jobs from './Jobs'
import * as ops from '../api/operations'
import { clearAuth, saveAuth } from '../store/auth'
vi.mock('../api/operations',()=>({getKeys:vi.fn(),createKey:vi.fn(),getUsage:vi.fn(),getJobs:vi.fn(),retryJob:vi.fn()}))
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
  vi.mocked(ops.getUsage).mockResolvedValue({summary:{totalTokens:1234,inputTokens:1000,outputTokens:234,calls:2,unsettled:1},costs:[],rankings:[{userId:'u',username:'member',displayName:'成员',totalTokens:1234,inputTokens:1000,outputTokens:234,calls:2,unsettled:1}],departments:[],sources:[],trend:[],items:[{id:'call',totalTokens:1234,displayName:'成员',model:'Model',source:'desktop_chat',accountingState:'complete',outcome:'succeeded',startedAt:Date.now()}],updatedAt:Date.now()})
  render(<MemoryRouter><Usage/></MemoryRouter>);expect(await screen.findByText('未完整结算')).toBeInTheDocument()
  expect(screen.getByText('全部用户')).toBeInTheDocument()
  expect(screen.getByText('尚无可估算费用',{exact:false})).toBeInTheDocument()
  expect(screen.getAllByTitle('1,234 Token')).toHaveLength(2)
  expect(within(screen.getByRole('cell',{name:'1K'})).getByTitle('1,000 Token')).toBeVisible()
  fireEvent.click(screen.getByRole('tab',{name:'调用明细'}))
  expect(await screen.findByRole('cell',{name:'1,234'})).toBeVisible()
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
 const workspace:ops.WorkspaceUsage = {
  summary:{totalTokens:1800,calls:5}, coverage:{known:4}, activity:{activeUsers:3,totalUsers:12},
  rankings:[{userId:'u',username:'member',displayName:'成员',departmentName:'产品部',userDeleted:0,totalTokens:900,calls:3}],
  departments:[{departmentId:'dev',name:'研发部',totalTokens:1234,activeUsers:2}],
  trend:[{day:'2026-11-30',calls:5,knownCalls:4,totalTokens:1800}],updatedAt:Date.now(),
 }
 it('shows only organization usage, the shared trend and the two rankings on the workspace', async () => {
  vi.mocked(ops.getUsage).mockResolvedValue(workspace)
  render(<MemoryRouter><Workspace/></MemoryRouter>)
  expect(await screen.findByText('用户使用率')).toBeVisible()
  expect(screen.getByText('25.0%')).toBeVisible()
  expect(screen.getByText('模型调用次数')).toBeVisible()
  expect(screen.getByText('活跃用户数')).toBeVisible()
  const chart = screen.getByRole('img',{name:/每日 Token 用量/})
  expect(chart).toBeVisible()
  expect(within(chart).getByText('1.8K')).toBeInTheDocument()
  expect(within(chart).getByText('2026-11-30，1,800 Token，5 次调用')).toBeInTheDocument()
  expect(screen.getByText(/单日峰值/)).toHaveTextContent('单日峰值 1.8K Token')
  expect(screen.queryByRole('button',{name:/查看每日数据/})).not.toBeInTheDocument()
  expect(screen.getByRole('link',{name:'成员'})).toHaveAttribute('href','/users/u')
  expect(screen.getByText('产品部')).toBeVisible()
  expect(screen.getByText('研发部')).toBeVisible()
  expect(within(screen.getByRole('cell',{name:'1.2K'})).getByTitle('1,234 Token')).toBeVisible()
  expect(screen.getByRole('cell',{name:'900'})).toBeVisible()
  expect(screen.getByRole('cell',{name:'617'})).toBeVisible()
  expect(screen.queryByText(/需要处理|模型与设备|共享知识|最近更新的共享文档|知识问答/)).not.toBeInTheDocument()
 })
 it('keeps the daily data table available in the usage trend tab', async () => {
  vi.mocked(ops.getUsage).mockResolvedValue({...workspace,costs:[],sources:[],items:[]})
  render(<MemoryRouter initialEntries={['/usage?tab=trend']}><Usage/></MemoryRouter>)
  const dailyData = await screen.findByRole('button',{name:/查看每日数据/, expanded:false})
  fireEvent.click(dailyData)
  expect(dailyData).toHaveAttribute('aria-expanded','true')
  expect(await screen.findByRole('cell',{name:'2026-11-30'})).toBeInTheDocument()
  expect(screen.getByRole('cell',{name:'1,800'})).toBeInTheDocument()
 })
 it('keeps the selected period when opening the full rankings and starts the month at Beijing midnight', async () => {
  const now=Date.parse('2026-11-30T16:15:00Z')
  const clock=vi.spyOn(Date,'now').mockReturnValue(now)
  try {
   vi.mocked(ops.getUsage).mockResolvedValue(workspace)
   const page=render(<MemoryRouter><Workspace/></MemoryRouter>)
   await screen.findByText('用户使用率')
   expect(ops.getUsage).toHaveBeenCalledWith({view:'workspace',from:now-30*86400000})
   fireEvent.click(screen.getByText('近 7 天'))
   await waitFor(()=>expect(ops.getUsage).toHaveBeenLastCalledWith({view:'workspace',from:now-7*86400000}))
   fireEvent.click(screen.getByText('本月'))
   const links=await screen.findAllByRole('link',{name:/查看全部/})
   const from=Date.parse('2026-12-01T00:00:00+08:00')
   expect(ops.getUsage).toHaveBeenLastCalledWith({view:'workspace',from})
   expect(links[0]).toHaveAttribute('href','/usage?tab=ranking&period=month')
   expect(links[1]).toHaveAttribute('href','/usage?tab=departments&period=month')
   page.unmount()
   vi.mocked(ops.getUsage).mockResolvedValue({...workspace,costs:[],sources:[],items:[]})
   render(<MemoryRouter initialEntries={['/usage?tab=departments&period=month']}><Usage/></MemoryRouter>)
   expect(await screen.findByRole('tab',{name:'部门与场景',selected:true})).toBeVisible()
   expect(ops.getUsage).toHaveBeenLastCalledWith(expect.objectContaining({from}))
  } finally { clock.mockRestore() }
 })
 it('does not present unknown usage as zero or show data from a different period on failure', async () => {
  vi.mocked(ops.getUsage).mockResolvedValueOnce({...workspace,summary:{calls:1,totalTokens:0},coverage:{known:0},
   rankings:[],departments:[],trend:[{day:'2026-11-30',totalTokens:0,calls:1,knownCalls:0}],
  }).mockRejectedValueOnce(new Error('暂时离线')).mockResolvedValueOnce({...workspace,trend:[]})
  render(<MemoryRouter><Workspace/></MemoryRouter>)
  expect(await screen.findByText(/当前调用的用量尚待核对/)).toBeVisible()
  expect(screen.getByText('—')).toBeVisible()
  fireEvent.click(screen.getByText('近 7 天'))
  expect(await screen.findByText('工作台加载失败')).toBeVisible()
  expect(screen.queryByText('25.0%')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:/重\s*试/}))
  expect(await screen.findByText('当前时间范围内暂无调用记录')).toBeVisible()
 })
})
