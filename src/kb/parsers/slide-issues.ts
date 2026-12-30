// These messages may be shown to project members and anonymous health checks.
// Never echo a conversion command, file path, response body or raw exception.
export const slideIssues = {
  invalid_package: '无法验证演示文稿结构',
  unsafe_object: '文件含嵌入对象、宏或活动内容，已阻止整页转换',
  unsafe_link: '文件含外部链接或不安全引用，已阻止整页转换',
  hidden_shape: '文件含隐藏对象，为避免泄露已跳过整页转换',
  unsupported_platform: '当前平台不支持隔离转换',
  office_missing: '未找到可运行的 LibreOffice Impress',
  sandbox_missing: '未找到可用的转换沙箱',
  sandbox_denied: '转换沙箱启动受限，请检查隔离环境和用户命名空间',
  worker_unavailable: '无法连接独立渲染服务，请检查容器与通信套接字',
  worker_busy: '独立渲染服务正在处理其他文档，请稍后重试',
  worker_protocol: '独立渲染服务返回的 PDF 数据不完整或格式异常',
  temporary_storage: '转换临时目录不可用或空间不足',
  conversion_timeout: '整页转换超时',
  conversion_failed: 'LibreOffice 转换失败',
  missing_pdf: '转换后未生成可读的 PDF',
  pdf_limit: '转换后的 PDF 超过 32 MiB',
  pdf_invalid: '无法打开转换后的 PDF',
  page_count_mismatch: '转换后的页数与可见页数不一致，已停止整页识别',
  raster_failed: '无法将 PDF 页面转成图片',
  image_limit: '整页图片超过 5 MiB',
  vision_empty: '已生成整页图片，但识图服务未返回可读内容',
  vision_failed: '已生成整页图片，但识图请求失败',
  vision_disabled: '未配置识图服务',
  vision_timeout: '整页识图超时',
  vision_quota: '识图配额不足',
  image_budget: '已达到本轮图片上限'
} as const

export type SlideIssue = keyof typeof slideIssues
