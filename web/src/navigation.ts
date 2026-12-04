import { AppstoreOutlined, FileTextOutlined, TeamOutlined, ApiOutlined, SettingOutlined } from '@ant-design/icons'

export const workspace = {
  path: '/workspace',
  title: '工作台',
  icon: AppstoreOutlined,
}

export const navigation = [
  {
    key: 'knowledge', label: '知识资产', icon: FileTextOutlined,
    pages: [
      { path: '/documents', title: '文档库', description: '管理共享文档、索引状态与版本。' },
      { path: '/memories', title: '组织经验', description: '维护已共享的经验、适用范围与时效。' },
      { path: '/skills', title: '技能库', description: '查看技能版本与安全检查结果，管理分发策略。' },
      { path: '/quality', title: '质量改进', description: '查看问答反馈与知识引用，跟进维护和检索复测。' },
    ],
  },
  {
    key: 'members', label: '成员与设备', icon: TeamOutlined,
    pages: [
      { path: '/users', title: '成员管理', description: '通过成员详情管理访问权限、模型用量和设备。' },
      { path: '/groups', title: '部门与访问分组', description: '维护组织层级和共享知识的访问范围。' },
      { path: '/clients', title: '设备与同步', description: '查看桌面设备的联系记录、配置应用与技能安装回执。' },
      { path: '/enterprise-policy', title: '客户端策略', description: '管理桌面端的知识与技能使用策略。' },
    ],
  },
  {
    key: 'models', label: '模型服务', icon: ApiOutlined,
    pages: [
      { path: '/model-config', title: '连接与配置', description: '配置组织模型并验证上游连接。' },
      { path: '/usage', title: '用量与排名', description: '检查调用、实际 Token 用量与结算记录。' },
      { path: '/quotas', title: '用量配额', description: '设置组织、部门、成员和密钥的用量规则。' },
      { path: '/credentials', title: '访问密钥', description: '分配和撤销成员或设备的模型访问密钥。' },
    ],
  },
  {
    key: 'system', label: '系统管理', icon: SettingOutlined,
    pages: [
      { path: '/security', title: '安全与隔离', description: '检查共享内容的自动发布结果，跟进异常和隔离记录。' },
      { path: '/jobs', title: '处理任务', description: '跟踪文档解析与索引进度，排查并重试失败任务。' },
      { path: '/audit', title: '审计日志', description: '按操作者、时间和操作类型查找管理记录。' },
      { path: '/system', title: '运行与备份', description: '检查服务能力，生成包含原始资产的完整备份。' },
    ],
  },
]

export const retrievalPath = '/quality?tab=test'
