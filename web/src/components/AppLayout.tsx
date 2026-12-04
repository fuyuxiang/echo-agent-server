import { Suspense, useEffect, useRef, useState } from 'react'
import { Layout, Menu, Dropdown, Avatar, Breadcrumb, Button, Drawer, Grid, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import {
  UserOutlined, LogoutOutlined, MenuFoldOutlined, MenuUnfoldOutlined,
  DownOutlined, SearchOutlined,
} from '@ant-design/icons'
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { loadAuth, clearAuth } from '../store/auth'
import * as api from '../api'
import { navigation, retrievalPath, workspace } from '../navigation'
import EchoBrand from './EchoBrand'
import PageHeader from './PageHeader'
import { LoadingState } from './PageFeedback'

const { Header, Sider, Content } = Layout

const items: MenuProps['items'] = [
  { key: workspace.path, icon: <workspace.icon />, label: workspace.title },
  ...navigation.map(group => ({
    key: group.key,
    icon: <group.icon />,
    label: group.label,
    children: group.pages.map(page => ({ key: page.path, label: page.title })),
  })),
]

export default function AppLayout() {
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  const auth = loadAuth()
  const content = useRef<HTMLElement>(null)
  const [collapsed, setCollapsed] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const isSmall = Grid.useBreakpoint().lg === false
  const compact = collapsed && !isSmall
  const isMember = pathname.startsWith('/users/')
  const selectedPath = isMember ? '/users' : pathname
  const group = navigation.find(item => item.pages.some(page => page.path === selectedPath))
  const page = group?.pages.find(item => item.path === selectedPath)
  const verifying = selectedPath === '/quality' && new URLSearchParams(search).get('tab') === 'test'
  const [openKeys, setOpenKeys] = useState<string[]>(() => group ? [group.key] : [])

  useEffect(() => {
    if (group) {
      setOpenKeys(keys => keys.includes(group.key) ? keys : [...keys, group.key])
    }
  }, [group, selectedPath])

  useEffect(() => {
    if (content.current) content.current.scrollTop = 0
    setDrawerOpen(false)
  }, [pathname])

  useEffect(() => {
    document.title = `${isMember ? '成员详情' : verifying ? '检索验证' : page?.title ?? workspace.title} · Echo Agent`
  }, [isMember, page, verifying])

  const logout = async () => {
    try {
      await api.logout()
    } finally {
      clearAuth()
      navigate('/login', { replace: true })
    }
  }

  const sidebar = (
    <div className="echo-sidebar-inner">
      <Link to={workspace.path} className="echo-sidebar-brand" aria-label="Echo Agent 工作台" onClick={() => setDrawerOpen(false)}>
        <EchoBrand compact={compact} />
      </Link>
      <nav className="echo-navigation" aria-label="主导航">
        {!compact && <div className="echo-navigation__label">组织管理</div>}
        <Menu
          mode="inline"
          inlineIndent={16}
          inlineCollapsed={compact}
          selectedKeys={[selectedPath]}
          openKeys={compact ? undefined : openKeys}
          onOpenChange={keys => { if (!compact) setOpenKeys(keys) }}
          items={items}
          onClick={({ key }) => { navigate(key); setDrawerOpen(false) }}
        />
      </nav>
    </div>
  )

  const toggleLabel = isSmall ? '打开导航' : compact ? '展开侧边栏' : '收起侧边栏'
  const trail = page ? [
    { title: <Link to={workspace.path}>工作台</Link> },
    { title: group?.label },
    { title: isMember || verifying ? <Link to={page.path}>{page.title}</Link> : page.title },
    ...(isMember || verifying ? [{ title: isMember ? '成员详情' : '检索验证' }] : []),
  ] : [{ title: workspace.title }]

  return (
    <Layout className="echo-app">
      <a className="echo-skip-link" href="#main-content">跳转到主要内容</a>
      {isSmall ? (
        <Drawer
          className="echo-mobile-navigation"
          title="主导航"
          placement="left"
          width={256}
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
        >
          {sidebar}
        </Drawer>
      ) : (
        <Sider className="echo-sidebar" width={216} collapsedWidth={64} collapsed={compact} trigger={null}>
          {sidebar}
        </Sider>
      )}
      <Layout className="echo-workspace">
        <Header className="echo-header">
          <div className="echo-header__navigation">
            <Tooltip title={toggleLabel}>
              <Button
                type="text"
                aria-label={toggleLabel}
                aria-expanded={isSmall ? drawerOpen : !compact}
                icon={compact || isSmall ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
                onClick={() => isSmall ? setDrawerOpen(true) : setCollapsed(value => !value)}
              />
            </Tooltip>
            <Breadcrumb items={trail} />
          </div>
          <div className="echo-header__actions">
            <Tooltip title="检索验证">
              <Link to={retrievalPath} className="echo-header-action" aria-label="检索验证" aria-current={verifying ? 'page' : undefined}>
                <SearchOutlined /><span>检索验证</span>
              </Link>
            </Tooltip>
            <Dropdown
              trigger={['click']}
              placement="bottomRight"
              menu={{ items: [{ key: 'logout', icon: <LogoutOutlined />, label: '退出登录', onClick: () => void logout().catch(() => {}) }] }}
            >
              <button type="button" className="echo-account" aria-label={`${auth?.user.displayName ?? '管理员'}，账号菜单`}>
                <Avatar size={28} icon={<UserOutlined />} />
                <span className="echo-account__name" title={auth?.user.displayName}>{auth?.user.displayName ?? '管理员'}</span>
                <DownOutlined className="echo-account__chevron" />
              </button>
            </Dropdown>
          </div>
        </Header>
        <Content id="main-content" ref={content} className="echo-content" tabIndex={-1}>
          <div className="echo-page">
            {page && !isMember && <PageHeader title={page.title} description={page.description} />}
            <div className="echo-page-body">
              <Suspense fallback={<LoadingState />}><Outlet /></Suspense>
            </div>
          </div>
        </Content>
      </Layout>
    </Layout>
  )
}
