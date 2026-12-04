import { useEffect, useState } from 'react'
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Result, Button } from 'antd'
import { LoadingState } from './PageFeedback'
import { clearAuth, loadAuth, saveAuth } from '../store/auth'
import { me } from '../api'

/**
 * 路由守卫。
 *
 * 这只是导航体验:防止用户点进一个必然 403 的页面。真正的鉴权在服务端,
 * 每个接口都会独立校验角色与可见范围 —— 绕过前端守卫拿不到任何数据。
 */
export default function ProtectedRoute() {
  const loc = useLocation()
  const navigate = useNavigate()
  const auth = loadAuth()
  const userId = auth?.user.id
  const role = auth?.user.role
  const [verification, setVerification] = useState<'pending' | 'verified' | 'error' | 'invalid'>('pending')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (role !== 'admin') return
    let cancelled = false
    setVerification('pending')
    void me().then(user => {
      if (cancelled) return
      const current = loadAuth()
      if (!current || current.user.id !== userId) return
      if (user.role !== 'admin') {
        clearAuth()
        setVerification('invalid')
        return
      }
      saveAuth({ ...current, user })
      setVerification('verified')
    }).catch((e: { response?: { status?: number } }) => {
      if (cancelled) return
      if (e.response?.status === 401 || e.response?.status === 403) {
        clearAuth()
        setVerification('invalid')
      } else setVerification('error')
    })
    return () => { cancelled = true }
  }, [userId, role, attempt])

  if (verification === 'invalid') return <Navigate to="/login" replace />
  if (!auth) return <Navigate to="/login" replace state={{ from: loc.pathname + loc.search }} />

  if (role !== 'admin') {
    return (
      <Result
        status="403"
        title="仅管理员可访问"
        subTitle="此页面为服务端管理后台，成员请使用 Echo Agent 桌面端。"
        extra={
          <Button type="primary" onClick={() => { clearAuth(); navigate('/login', { replace: true }) }}>
            返回登录
          </Button>
        }
      />
    )
  }

  if (verification === 'error') return <Result status="warning" title="无法验证管理员身份" subTitle="请检查网络连接后重试。" extra={<Button onClick={() => setAttempt(n => n + 1)}>重试</Button>} />
  if (verification !== 'verified') return <LoadingState label="正在验证管理员身份…" />

  return <Outlet />
}
