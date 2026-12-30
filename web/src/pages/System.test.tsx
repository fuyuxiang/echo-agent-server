import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import client from '../api/client'
import { fmtTime } from '../utils/format'
import { System } from './Operations'

vi.mock('../api/client', () => ({ default: { get: vi.fn(), post: vi.fn() } }))
beforeEach(() => vi.resetAllMocks())

const system = { capabilities: { 图像理解: true }, schemaVersion: 36 }
const ready = { status: 'ready', code: 'ok', message: '已成功生成整页图片', checkedAt: 1798704000000 }

describe('PPT 整页渲染自检', () => {
  it('shows the render failure separately from model configuration and supports a manual check', async () => {
    vi.mocked(client.get).mockResolvedValue({ ...system, slideRender: {
      status: 'unavailable', code: 'sandbox_unavailable', message: '无法启动隔离环境', checkedAt: 1798700000000,
    } })
    vi.mocked(client.post).mockResolvedValue(ready)
    render(<System />)
    expect(await screen.findByText('无法启动隔离环境')).toBeVisible()
    expect(screen.getByText('已配置')).toBeVisible()
    expect(screen.getByText('sandbox_unavailable')).toBeVisible()
    expect(client.post).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '立即自检' }))
    expect(await screen.findByText(ready.message)).toBeVisible()
    expect(client.post).toHaveBeenCalledWith('/api/v1/admin/slide-render/check', {}, { timeout: 45000 })
    expect(screen.getByText('最近自检 ' + fmtTime(ready.checkedAt))).toBeVisible()
    expect(screen.queryByText('无法启动隔离环境')).not.toBeInTheDocument()
  })

  it('does not present a previous success as the result of a timed-out check', async () => {
    vi.mocked(client.get).mockResolvedValue({ ...system, slideRender: ready })
    vi.mocked(client.post).mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(ready)
    render(<System />)
    expect(await screen.findByText(ready.message)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '立即自检' }))
    expect(await screen.findByText(/未获取到本次自检结果/)).toBeVisible()
    expect(screen.queryByText(ready.message)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /立即自检/ }))
    expect(await screen.findByText(ready.message)).toBeVisible()
  })

  it('refreshes an in-progress check without starting another conversion', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(client.get)
        .mockResolvedValueOnce({ ...system, slideRender: { status: 'checking', code: 'checking', message: '正在转换样本', checkedAt: null } })
        .mockResolvedValue({ ...system, slideRender: ready })
      await act(async () => { render(<System />) })
      expect(screen.getByText('正在转换样本')).toBeVisible()
      expect(screen.getByRole('button', { name: '立即自检' })).toBeDisabled()
      await act(() => vi.advanceTimersByTimeAsync(5000))
      expect(screen.getByText(ready.message)).toBeVisible()
      await act(() => vi.advanceTimersByTimeAsync(5000))
      expect(client.get).toHaveBeenCalledTimes(2)
      expect(client.post).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps checks disabled when document analysis is off', async () => {
    vi.mocked(client.get).mockResolvedValue({ ...system, slideRender: {
      status: 'disabled', code: 'disabled', message: '文档分析未开启', checkedAt: null,
    } })
    render(<System />)
    expect(await screen.findByText('文档分析未开启')).toBeVisible()
    expect(screen.getByRole('button', { name: '立即自检' })).toBeDisabled()
  })

  it('keeps backups available on older servers without claiming render support', async () => {
    vi.mocked(client.get).mockResolvedValue(system)
    render(<System />)
    expect(await screen.findByText('下载完整备份')).toBeVisible()
    expect(screen.getByText(/服务端尚未提供整页渲染状态/)).toBeVisible()
    expect(screen.queryByRole('button', { name: '立即自检' })).not.toBeInTheDocument()
  })
})

it('shows independent parser, Word and model status and rechecks only the chosen capability', async () => {
    vi.mocked(client.get).mockResolvedValue({...system, slideRender:ready,
        documentParse:{ ...ready, message:'可见正文通过' },
        wordRender:{ status:'unavailable',code:'word_font',message:'缺少分页字体',checkedAt:1798704000000 },
        documentVision:{ status:'unknown',message:'模型尚未验证',checkedAt:null }
    })
    vi.mocked(client.post).mockResolvedValue({...ready,message:'分页检查通过'})
    render(<System />)
    expect(await screen.findByText('可见正文通过')).toBeVisible()
    expect(screen.getByText('缺少分页字体')).toBeVisible()
    expect(screen.getByText('模型尚未验证')).toBeVisible()
    expect(screen.getByRole('link',{name:'前往模型验证'})).toHaveAttribute('href','/model-config')
    fireEvent.click(screen.getByRole('button',{name:'复检 Word 分页'}))
    expect(await screen.findByText('分页检查通过')).toBeVisible()
    expect(client.post).toHaveBeenCalledOnce()
    expect(client.post).toHaveBeenCalledWith('/api/v1/admin/word-render/check',{}, {timeout:45000})
})
