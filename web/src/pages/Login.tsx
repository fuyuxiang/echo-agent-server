import { useEffect, useState } from 'react'
import { Form, Input, Button } from 'antd'
import { ArrowRightOutlined } from '@ant-design/icons'
import { useLocation, useNavigate } from 'react-router-dom'
import * as api from '../api'
import { saveAuth } from '../store/auth'
import EchoBrand from '../components/EchoBrand'

export default function Login() {
  const navigate = useNavigate()
  const { state } = useLocation()
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    document.title = '管理员登录 · Echo Agent'
  }, [])

  const submit = async ({ username, password }: { username: string; password: string }) => {
    setBusy(true)
    try {
      saveAuth(await api.login(username, password))
      const from = state?.from
      const target = typeof from === 'string' && /^\/(?![\/\\])/.test(from) && from !== '/login' ? from : '/workspace'
      navigate(target, { replace: true })
    } catch {
      // 登录失败由 API 客户端统一提示。
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="echo-login">
      <div className="echo-login__masthead"><EchoBrand /></div>
      <section className="echo-login-form" aria-labelledby="login-title">
        <div className="echo-login-form__heading">
          <h1 id="login-title">管理员登录</h1>
        </div>
        <Form onFinish={submit} size="large" layout="vertical" requiredMark={false}>
          <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }]}>
            <Input placeholder="输入用户名" autoComplete="username" />
          </Form.Item>
          <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
            <Input.Password placeholder="输入密码" autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={busy} icon={<ArrowRightOutlined aria-hidden />} iconPosition="end">
            登录
          </Button>
        </Form>
      </section>
    </main>
  )
}
