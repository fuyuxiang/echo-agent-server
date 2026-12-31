import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Grid } from 'antd'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import ModelConfig from './ModelConfig'
import MemberDetail from './MemberDetail'
import Users, { DeleteMemberButton } from './Users'
import DeviceTable from '../components/DeviceTable'
import AppLayout from '../components/AppLayout'
import RouteErrorBoundary from '../components/RouteErrorBoundary'
import * as api from '../api'
import * as ops from '../api/operations'
import client from '../api/client'
import { saveAuth } from '../store/auth'

vi.mock('../api',()=>({getModelConfig:vi.fn(),putModelConfig:vi.fn(),listUsers:vi.fn(),previewUserDeletion:vi.fn(),deleteUser:vi.fn(),listGroups:vi.fn(),importMembers:vi.fn()}))
vi.mock('../api/operations',()=>({getGatewaySettings:vi.fn(),testModel:vi.fn(),testDocuments:vi.fn(),getUsage:vi.fn()}))
vi.mock('../api/client',()=>({default:{get:vi.fn(),post:vi.fn()}}))
const renderPage=(element:React.ReactNode,path='/')=>render(<MemoryRouter initialEntries={[path]}>{element}</MemoryRouter>)
beforeEach(()=>{
 vi.resetAllMocks()
 vi.spyOn(Grid,'useBreakpoint').mockReturnValue({lg:true})
 saveAuth({accessToken:'test',refreshToken:'test',user:{id:'admin',username:'admin',displayName:'管理员',role:'admin',clearance:2,groups:[],scopes:[]}})
 vi.mocked(api.listGroups).mockResolvedValue([]);vi.mocked(api.listUsers).mockResolvedValue([])
 vi.mocked(api.previewUserDeletion).mockResolvedValue({ownedProjectCount:0,projectVersion:'empty',candidates:[]})
 vi.mocked(ops.getGatewaySettings).mockResolvedValue({baseUrl:'https://server/api/v1/llm/v1',publicBaseUrl:'',maxOutputTokens:8192,protocols:['chat'],models:{},inputPrice:null,cachedPrice:null,outputPrice:null,currency:'CNY'})
})
describe('complete administration journeys',()=>{
 const common = { email:null, clearance:0, tokenVersion:1, createdAt:1, lastSeenAt:null }
 const admin = { ...common, id:'admin', username:'admin', displayName:'管理员', role:'admin', status:'active' } as const
 const member = { ...common, id:'alice-id', username:'alice', displayName:'小林', role:'member', status:'disabled' } as const
 it('uploads the selected member workbook and refreshes the member list', async () => {
  vi.mocked(api.listUsers).mockResolvedValueOnce([admin]).mockResolvedValue([admin, member])
  vi.mocked(api.importMembers).mockResolvedValue({ rows: 2, createdMembers: 1, updatedMembers: 0, unchangedMembers: 0, createdGroups: 2 })
  renderPage(<Users/>, '/users')
  await screen.findByText('admin')
  fireEvent.click(screen.getByText('导入成员'))
  const submit = screen.getByText('开始导入').closest('button')!
  expect(submit).toBeDisabled()
  const file = new File(['Excel data'], 'members.xlsx')
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })
  expect(submit).toBeEnabled()
  fireEvent.click(submit)
  expect(await screen.findByText('导入完成')).toBeInTheDocument()
  expect(api.importMembers).toHaveBeenCalledWith(file)
  expect(await screen.findByText('小林')).toBeInTheDocument()
 }, 20000)
 const confirmDeletion = async () => {
  const button = screen.getByRole('button',{name:'确认删除'})
  await waitFor(()=>expect(button).toBeEnabled())
  fireEvent.click(button)
 }
 it('keeps the member when deletion is cancelled or rejected',async()=>{
  const onDeleted = vi.fn()
  vi.mocked(api.deleteUser).mockRejectedValueOnce(new Error('项目负责人'))
  render(<DeleteMemberButton user={member} onDeleted={onDeleted} />)
  const remove = screen.getByLabelText('删除成员')
  fireEvent.click(remove)
  expect(await screen.findByText('小林（alice）')).toBeInTheDocument()
  expect(screen.getByText(/删除后无法恢复账号/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:/取\s*消/}))
  await waitFor(()=>expect(screen.queryByText('小林（alice）')).not.toBeInTheDocument())
  expect(api.deleteUser).not.toHaveBeenCalled()
  fireEvent.click(remove)
  await confirmDeletion()
  await waitFor(()=>expect(api.previewUserDeletion).toHaveBeenCalledTimes(3))
  expect(screen.getByText('小林（alice）')).toBeInTheDocument()
  expect(api.deleteUser).toHaveBeenCalledWith('alice-id')
  expect(onDeleted).not.toHaveBeenCalled()
  expect(remove).toBeInTheDocument()
 })
 it('requires a successor, refreshes stale ownership and lets the administrator take over',async()=>{
  const onDeleted = vi.fn()
  vi.mocked(api.previewUserDeletion)
    .mockResolvedValueOnce({ownedProjectCount:1,projectVersion:'old',candidates:[admin]})
    .mockResolvedValue({ownedProjectCount:2,projectVersion:'new',candidates:[admin]})
  vi.mocked(api.deleteUser).mockRejectedValueOnce(new Error('项目已变化')).mockResolvedValue({deleted:true})
  render(<DeleteMemberButton user={member} onDeleted={onDeleted} />)
  expect(api.previewUserDeletion).not.toHaveBeenCalled()
  fireEvent.click(screen.getByLabelText('删除成员'))
  for (const count of [1,2]) {
    expect(await screen.findByText(`该成员负责 ${count} 个协作项目`)).toBeInTheDocument()
    const confirm = screen.getByRole('button',{name:/交接并删除/})
    expect(confirm).toBeDisabled()
    fireEvent.mouseDown(screen.getByRole('combobox',{name:'项目接手人'}))
    fireEvent.click(await screen.findByText('管理员（admin） · 我'))
    expect(confirm).toBeEnabled()
    expect(onDeleted).not.toHaveBeenCalled()
    fireEvent.click(confirm)
    expect(api.deleteUser).toHaveBeenLastCalledWith('alice-id',{transferToUserId:'admin',projectVersion:count===1?'old':'new'})
  }
  await waitFor(()=>expect(onDeleted).toHaveBeenCalledTimes(1))
 })
 it('does not allow deletion until the project check succeeds',async()=>{
  vi.mocked(api.previewUserDeletion).mockRejectedValueOnce(new Error('offline'))
  render(<DeleteMemberButton user={member} onDeleted={vi.fn()} />)
  fireEvent.click(screen.getByLabelText('删除成员'))
  expect(await screen.findByText('无法核对协作项目')).toBeInTheDocument()
  const confirm = screen.getByRole('button',{name:'确认删除'})
  expect(confirm).toBeDisabled()
  fireEvent.click(screen.getByRole('button',{name:/重\s*试/}))
  await waitFor(()=>expect(confirm).toBeEnabled())
  expect(api.deleteUser).not.toHaveBeenCalled()
 })
 it('refreshes after deleting a member and never offers to delete the signed-in administrator',async()=>{
  vi.mocked(api.listUsers).mockResolvedValueOnce([admin,member]).mockResolvedValue([admin])
  vi.mocked(api.deleteUser).mockResolvedValue({deleted:true})
  renderPage(<Users/>, '/users')
  const remove = await screen.findByLabelText('删除成员 alice')
  expect(screen.queryByLabelText('删除成员 admin')).not.toBeInTheDocument()
  fireEvent.click(remove)
  expect(api.deleteUser).not.toHaveBeenCalled()
  await confirmDeletion()
  await waitFor(()=>expect(screen.queryByText('小林')).not.toBeInTheDocument())
  expect(api.deleteUser).toHaveBeenCalledWith('alice-id')
  expect(api.listUsers).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('link',{name:'管理员'})).toBeInTheDocument()
 })
 it('returns to the member list after deleting from the detail page',async()=>{
  vi.mocked(client.get).mockResolvedValue({user:{id:'alice-id',username:'alice',displayName:'小林',role:'member',status:'active',clearance:1,groups:[]},summary:{calls:0,totalTokens:0,successfulCalls:0,unsettled:0},devices:[],coverage:{total:0,reported:0},scopes:[]})
  vi.mocked(api.deleteUser).mockResolvedValue({deleted:true})
  renderPage(<Routes>
    <Route path="/users/:id" element={<MemberDetail/>}/>
    <Route path="/users" element={<div>组织成员列表</div>}/>
  </Routes>, '/users/alice-id')
  fireEvent.click(await screen.findByLabelText('删除成员'))
  await confirmDeletion()
  expect(await screen.findByText('组织成员列表')).toBeVisible()
  expect(api.deleteUser).toHaveBeenCalledWith('alice-id')
 })
 it('offers recovery from a failed page without exposing the internal error',()=>{
  const spy=vi.spyOn(console,'error').mockImplementation(()=>{})
  function Broken():React.ReactNode{throw new Error('internal credential context must not be rendered')}
  renderPage(<RouteErrorBoundary><Broken/></RouteErrorBoundary>)
  expect(screen.getByRole('alert')).toHaveTextContent('页面暂时无法显示')
  expect(screen.getByRole('button',{name:'刷新页面'})).toBeInTheDocument()
  expect(screen.queryByText('internal credential context must not be rendered')).not.toBeInTheDocument()
  spy.mockRestore()
 })
 it('keeps five main navigation entries and expands the active member section',async()=>{
  renderPage(<AppLayout/>,'/users')
  expect(screen.getByRole('menuitem',{name:/知识资产/})).toBeInTheDocument()
  expect(screen.getByRole('menuitem',{name:/成员与设备/})).toBeInTheDocument()
  expect(screen.getByRole('menuitem',{name:/模型服务/})).toBeInTheDocument()
  expect(screen.getByRole('menuitem',{name:/系统管理/})).toBeInTheDocument()
  expect(screen.getByRole('menuitem',{name:/成员管理/})).toBeVisible()
  expect(screen.queryByRole('menuitem',{name:'审计日志'})).not.toBeInTheDocument()
 })
 it('keeps only asset libraries in the knowledge menu and removes the verification shortcut',()=>{
  renderPage(<AppLayout/>,'/documents')
  for (const name of ['文档库','技能库']) expect(screen.getByRole('menuitem',{name})).toBeVisible()
  expect(screen.queryByRole('menuitem',{name:'质量改进'})).not.toBeInTheDocument()
  expect(screen.queryByRole('link',{name:'检索验证'})).not.toBeInTheDocument()
 })
 it('keeps independent edits and tests the unsaved connection without publishing it',async()=>{
  vi.mocked(api.getModelConfig).mockResolvedValue({configured:true,chatProvider:'openai-compatible',chatModel:'original-model',chatBaseUrl:'https://upstream/v1',embedModel:'embed',embedDim:1024,hasCredential:true,proxied:true})
  vi.mocked(api.putModelConfig).mockRejectedValueOnce(new Error('暂时离线')).mockResolvedValue({updated:true})
  vi.mocked(ops.testModel).mockResolvedValue({success:true,message:'已返回 1024 维向量',latencyMs:21,checkedAt:Date.now(),draft:true})
  renderPage(<ModelConfig/>)
  const input=await screen.findByLabelText('主模型名称')
  fireEvent.change(input,{target:{value:'edited-model'}})
  fireEvent.change(screen.getByLabelText('嵌入接口地址'),{target:{value:'https://kb/v1/embeddings'}})
  fireEvent.change(screen.getByLabelText('嵌入 API Key'),{target:{value:'new-embed-key'}})
  fireEvent.click(screen.getByLabelText('测试语义检索连接'))
  expect(await screen.findByText('已返回 1024 维向量')).toBeVisible()
  expect(ops.testModel).toHaveBeenCalledWith('embed',expect.objectContaining({embedUrl:'https://kb/v1/embeddings',embedKey:'new-embed-key'}))
  expect(api.putModelConfig).not.toHaveBeenCalled()
  const save=screen.getByText('保存语义检索').closest('button')!
  fireEvent.click(save)
  await waitFor(()=>expect(api.putModelConfig).toHaveBeenCalledTimes(1))
  expect(screen.getByLabelText('嵌入 API Key')).toHaveValue('new-embed-key')
  await waitFor(()=>expect(save).toBeEnabled())
  fireEvent.click(save)
  await waitFor(()=>expect(screen.getByLabelText('嵌入 API Key')).toHaveValue(''))
  expect(api.putModelConfig).toHaveBeenLastCalledWith({section:'embed',embedModel:'embed',embedDim:1024,embedUrl:'https://kb/v1/embeddings',embedKey:'new-embed-key'})
  expect(input).toHaveValue('edited-model')
  fireEvent.click(screen.getByText('保存主模型').closest('button')!)
  await waitFor(()=>expect(api.putModelConfig).toHaveBeenCalledTimes(3))
  expect(api.putModelConfig).toHaveBeenLastCalledWith(expect.objectContaining({section:'chat',chatModel:'edited-model'}))
  expect(ops.testModel).toHaveBeenCalledTimes(1)
 },20000)
 it('saves an Ark Agent Plan connection using only its URL and key',async()=>{
  vi.mocked(api.getModelConfig).mockResolvedValue({configured:false,chatProvider:'openai-compatible',chatModel:null,embedModel:'embed',embedDim:1024,hasCredential:false,proxied:true})
  vi.mocked(api.putModelConfig).mockResolvedValue({updated:true})
  renderPage(<ModelConfig/>)
  const baseUrl=await screen.findByLabelText('上游 Base URL')
  expect(screen.getByLabelText('主模型名称')).toBeVisible()
  const planUrl='https://ark.cn-beijing.volces.com/api/plan/v3/'
  fireEvent.change(baseUrl,{target:{value:planUrl}})
  expect(screen.queryByLabelText('主模型名称')).not.toBeInTheDocument()
  expect(screen.queryByLabelText('接口类型')).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('上游 API Key'),{target:{value:'plan-key'}})
  fireEvent.click(screen.getByRole('button',{name:'保存主模型'}))
  await waitFor(()=>expect(api.putModelConfig).toHaveBeenCalledWith({section:'chat',chatBaseUrl:planUrl,chatKey:'plan-key'}))
 })
 it('allows disabling rerank without clearing its endpoint and shows advanced service controls',async()=>{
  vi.mocked(api.getModelConfig).mockResolvedValue({configured:false,chatProvider:'openai-compatible',chatModel:null,embedModel:'embed',embedDim:1024,hasCredential:false,proxied:true,rerankUrl:'https://kb/rerank',rerankEnabled:true})
  vi.mocked(api.putModelConfig).mockResolvedValue({updated:true})
  renderPage(<ModelConfig/>)
  fireEvent.click(await screen.findByLabelText('启用检索精排'))
  expect(screen.getByLabelText('精排接口地址')).toBeDisabled()
  fireEvent.click(screen.getByText('保存检索精排').closest('button')!)
  await waitFor(()=>expect(api.putModelConfig).toHaveBeenCalledWith(expect.objectContaining({section:'rerank',rerankEnabled:false,rerankUrl:'https://kb/rerank'})))
  fireEvent.click(screen.getByText('高级设置'))
  fireEvent.click(screen.getByText('独立知识库图片和扫描件'))
  expect(screen.getByText(/项目文件、项目群和 Echo 附件不会发送/).closest('details')).toHaveAttribute('open')
  fireEvent.change(screen.getByLabelText('文字识别接口地址'),{target:{value:'https://kb/extract'}})
  fireEvent.click(screen.getByLabelText('使用主模型理解图片'))
  expect(screen.getByLabelText('图片理解接口地址')).toBeDisabled()
  fireEvent.click(screen.getByText('保存高级设置').closest('button')!)
  await waitFor(()=>expect(api.putModelConfig).toHaveBeenLastCalledWith(expect.objectContaining({section:'advanced',vlmUseChat:true,ocrUrl:'https://kb/extract'})))
 },20000)
 it('shows onboarding and effective shared permissions in a member detail without private assets',async()=>{
  vi.mocked(client.get).mockResolvedValue({user:{id:'alice',username:'alice',displayName:'小林',role:'member',status:'active',clearance:1,groups:[]},summary:{calls:1,knownCalls:0,totalTokens:0,successfulCalls:0,unsettled:1},devices:[],coverage:{total:0,reported:0},scopes:[{id:'org',name:'全公司',kind:'org'}],baseUrl:'https://server/api/v1/llm/v1',serverUrl:'https://server'})
  renderPage(<Routes><Route path="/users/:id" element={<MemberDetail/>}/></Routes>,'/users/alice?welcome=1')
  expect(await screen.findByText('客户端接入指引')).toBeInTheDocument()
  expect(screen.getByText('https://server')).toBeInTheDocument()
  expect(screen.getByText('使用桌面端；管理端仅管理员可登录')).toBeInTheDocument()
  expect(screen.getByText('全公司')).toBeInTheDocument()
  expect(screen.getByText('—')).toBeInTheDocument()
 })
 it('shows partial installation failures as readable receipts rather than claiming a complete rollout',async()=>{
  renderPage(<DeviceTable items={[{userId:'alice',deviceId:'dev',displayName:'小林',heartbeatAt:Date.now(),skillReceiptAt:Date.now(),skillReceiptsComplete:0,receiptJson:JSON.stringify([{skillId:'s',versionId:'v',name:'知识复核',version:'1.0',state:'failed',error:'包校验失败'}])}]} loading={false} reload={vi.fn()} />)
  fireEvent.click(screen.getByRole('button',{name:'详情'}))
  expect(await screen.findByText('本次技能同步未完整完成，下列为已确认的部分回执')).toBeInTheDocument()
  expect(screen.getByText('知识复核')).toBeInTheDocument();expect(screen.getByText('安装失败')).toBeInTheDocument()
  expect(screen.getByText('包校验失败')).toBeInTheDocument()
 })
})

it('shows the saved recipient and cost notice before an explicit visual capability test', async () => {
  vi.mocked(api.getModelConfig).mockResolvedValue({configured:true,chatProvider:'openai',chatModel:'live',revision:9,
    embedModel:'embed',embedDim:1024,hasCredential:true,proxied:true,
    documentModels:[{model:'live',host:'upstream.test',status:'unknown',mainImages:0}]})
  renderPage(<ModelConfig/>)
  expect(await screen.findByText(/upstream.test/)).toBeVisible()
  expect(screen.getByText(/合成样本.*费用/)).toBeVisible()
  expect(ops.testDocuments).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button',{name:/验证 live 图文/}))
  expect(ops.testDocuments).toHaveBeenCalledWith('live',9)
}, 20000)
