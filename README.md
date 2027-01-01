# echo-agent-server

Echo Agent 企业组织记忆与项目协作服务端。仓库包含 Fastify API、SQLite 数据与向量索引、异步文档摄取、Agentic RAG、项目群与任务交付、模型网关、MCP、Skill 分发、审计与用量统计，以及 `web/` 下的 React 管理后台。

## 能力边界

- 知识库文档包括 Markdown、TXT、CSV、PDF、DOCX、PPTX、XLSX、图片、音频和视频。项目群支持的分析格式与授权范围见下节。
- 检索：权限过滤后的 BM25 + 向量召回 + 精排，答案逐条带原文引用。
- 管理：用户、分组、空间、企业策略、文档安全扫描与发布、知识提升、组织记忆、模型配置、问答统计与审计。
- 接入：JWT API、OpenAI-compatible chat proxy、SSE 知识问答、MCP、增量同步。
- 安全：RBAC、scope/密级过滤、ClamAV 故障关闭、服务端密钥加密、管理后台 HttpOnly refresh cookie、CSP、限流、迁移前备份和周期在线备份。

独立知识库可配置图片理解、扫描件 OCR 和音视频转写。使用 `MiniMax-M3` 主模型时，未配置独立接口的图片理解、OCR 和转写可复用该连接，转写使用 `/speech_to_text`，默认模型映射为 `asr-1.0`。视频抽取最多 24 帧，与音轨转写一起建立索引。图片和音视频上传在缺少必需能力时返回 503。`GET /api/v1/health` 的 `models.readinessReasons` 报告部署所要求能力的缺失项。

组织文档上传在技术扫描通过后自动发布并异步建立索引：个人空间由本人上传，团队空间由成员上传，成员可向有权访问的组织空间显式上传，历史待处理记录会自动重新扫描。提交者可查看和下载自己的原件，也可移除自己的提交；移除已发布文档会立即归档并清除检索索引，原始文件字节保留在持久化存储中。客户端文件夹上传保留顶层目录、子目录和空目录；文件名与目录关系分开保存，历史文档保持在根目录。目录继承所属授权范围，文档版本更新保留目录。

目录接口：`POST /api/v1/document-folders/import` 接收 `scopeId`、可选 `parentFolderId` 和相对目录 `paths`；文档提交额外接收可选 `folderId`。`GET /api/v1/knowledge/library?resource=documents&folderId=root` 返回目录优先的统一分页，以及 `supportsFolders`、`folders`、`breadcrumbs`、`documentTotal`、`folderTotal`。省略 `folderId` 继续返回旧版平铺列表；搜索结果带 `folderId`、`folderPath`。同内容在不同目录或不同文件名下保留独立入口，同目录同名同内容跳过重复，同名不同内容返回 409 并提示上传新版本。数据库迁移 014 只为历史文档增加空目录归属，不拆解旧标题或改写原有文档与版本。

## 项目群 Echo 分析

项目群支持普通文件分享、手动转存和单轮授权分析。普通分享后可在「群聊文件」中查找、下载。原发送者可将有权操作的群文件转存为独立项目文档。项目文档分别报告原件存储、索引及视觉状态。图片可仅保存原件，带文字的文档可建立正文索引，视觉核对需要单轮授权。已转存的副本保留自己的版本和访问权限。

本版数据库迁移到 42。迁移保留群消息和原文件，并取消不符合当前授权策略的待处理或失败附件分析。部署、备份、验收和回退见[项目群服务端升级说明](docs/echo-project-deployment.md)。

| 环境变量 | 默认 | 作用与前提 |
|---|---|---|
| `ECHO_PROJECT_ANALYSIS` | `false` | 按问题区分项目事实与建议，支持公开检索和专家复核。 |
| `ECHO_PROJECT_ANALYSIS_DOCUMENTS`、`ECHO_DOCUMENT_PLANNER` | `false` | 在分析已启用时开放 V2 逐文件阅读计划，支持指定页码和逐项处理。 |
| `ECHO_DIRECT_DOCUMENT_VISION` | `false` | 开放主模型图片直读。所选模型须通过图文验证，本轮须授权相应的嵌图或整页图。 |
| `ECHO_WORD_PAGE_RENDER` | `false` | 在群分析、文档和阅读计划均启用时，配合支持 Writer 的隔离渲染套接字提供 Word 分页。 |
| `ECHO_PROJECT_CHAT_FILE_PROMOTION` | `true` | 允许新增群文件转存和重试失败的转存索引。 |
| `ECHO_PROJECT_TASK_CHAT_FILES` | `false` | 允许本人将自己的群文件交给本人负责的团队 Echo 任务，需单独授权执行设备。 |
| `ECHO_PROJECT_TASK_REPLY_FILES` | `true` | 任务附件启用时，允许通过 Echo 的直接回复重新选择本人原消息中的附件。 |

启动时加载这些开关。客户端登录后通过 `GET /api/v1/projects/capabilities` 协商能力。附件阅读要求 `projectEchoAnalysis=true`、`projectEchoDocuments=true`、`documentPlanVersion=1` 和 `projectEchoMainOnly=true`，并在 V2 `echoRequest` 中逐项确认文字、图片、页码和接收方。接收方只允许项目当前主模型 `main`，独立知识库的图片理解和 OCR 配置不参与项目分析。旧客户端仍可发文字或单独分享文件，旧版附件分析需升级并重新确认。

管理员在「模型服务 → 连接与配置 → 主模型图文验证」对已保存的连接使用合成样本。证据按组织和连接保存，成功结果有效 24 小时。项目群设置的 `documentCapabilities` 给出所选模型、接收主机、验证状态、能力修订和每次可收图片数。未验证时可重新确认仅文字授权，图片和版式缺口随回复展示。阅读详情逐文件记录页码、文字范围、图片准备与接收状态，以及实际核对结果。直传用户 PDF 原件目前未开放。

组织可选配置 `ECHO_PROJECT_SEARCH_URL`（HTTPS）与 `ECHO_PROJECT_SEARCH_KEY_FILE`。搜索端接收 POST JSON `{"query":"用户单独核对的公开词"}`，如有密钥则通过 Bearer 传递。应答为 `{"results":[{"title":"标题","url":"https://example.org","snippet":"网页摘要"}]}`。限时 8 秒、256 KiB，最多保留 5 条 HTTPS 来源，禁止重定向。未配置时关闭。群设置和会话快照只显示服务主机及配置版本。发送人需要核对可公开的词，搜索服务不接收原问题、项目材料或附件。服务地址变化后需重新选择。

新版客户端在提及 Echo 时随消息提交可选 `echoRequest`。其中 `gatewayRevision` 取本次看到的 `projectEchoRevision`，模型配置变更时返回 409，需刷新后重新确认。未带请求的旧客户端保持原有行为。只有明确选择的本次上传或本人直接引用且仍可见的文件才用于分析。成员身份、邀请、项目策略、模型配置和消息版本在处理期间重复检查。只分享文件不会启动分析，分析结果向群内公开，不自动入库。一般建议与项目事实分开，事实仍走证据审查。

直接回复本人发起的分析结果并单独提及一位专家时，可授权该专家复核公开的分析文字。此授权不包含原始群文件、其他会话或长期记忆。

文件交付给执行设备需另选清单。服务端核对来源修订、角色、任务版本、设备和租约，下载按执行修订逐个记账。撤回和失权会使后续领取或登记失效。设备重连可按同一接手请求恢复原执行会话。交付草稿通过私密送审，验收后需明确发布才能成为项目资料。共享执行报告隐藏本机路径和本地文件链接。

停用时保留新版服务和数据库，关闭相应开关并重启，撤销不再需要的设备授权。若必须恢复旧程序，使用配套的升级前备份并单独处理备份后的新数据，勿将旧程序直接指向已升级库。

群文件每条新上传合计最多 5 MiB。每轮最多选择 10 项，普通文件处理限时 120 秒，全文 210 秒，合计最多 12 张图片或渲染页，交给最终回答的附件内容最多 24,000 字。普通问答优先选择相关片段。全文模式对超长内容每份最多处理 144,000 字，分批摘录并核对原文，缺失片段在回复中列出。格式另有限制。所有模型调用沿用项目授权、用量统计及限额。

群内可分析图片、PPTX、PDF、DOCX、XLSX、CSV、TXT 和 Markdown。PPTX 在前 200 张幻灯片中按顺序提取可见页结构，跳过隐藏页与备注。普通提问优先处理含图或图表的页，逐项或版式检查可处理授权范围内的非空文字页。整页渲染失败时可识别已授权的可关联嵌图，并按页说明缺口。PDF 默认读取前 100 页文字，图像受当轮 12 张总预算约束。可重新选择原附件并指定页码补读，单轮至多选择 100 页。已启用隔离分页的 Word 支持指定页正文，只有授权并需要版式时才会转图。GIF 首帧转换依赖 ffmpeg。

表格默认保留单元格位置和原值。CSV 使用 UTF-8，最多 512 KiB、500 条记录、128 列。显式上传的项目 CSV 资料按文本扫描，按表格索引，超限请拆分。群内 XLSX 最多读 32 张可见表、10,000 个可见单元格和 24,000 字。请求合计时以首行为列名，按每张表的可见明细重算最多 12 个完整数值列。仅支持普通十进制和覆盖整个连续明细区的简单 SUM 合计行。不会执行任意公式、按条件筛选或换算混合单位。

群附件分析独立于知识库摄取队列。服务记录处理阶段和临时引用，在系统临时目录加密保存可恢复的中间结果，任务结束时清理，异常残留按 24 小时期限回收。进程恢复后复核权限、来源、修订与租约，最多自动重新领取两次。临时结果缺失时可在授权范围内重做允许重试的阶段，已提交但无确认的主模型图文请求会记录缺口。隔离渲染工作目录在正常结束、失败或取消时删除，硬中断后的未登记临时目录由系统回收。

安全扫描限制群 Office 文件解压后最多 32 MiB 和 2,000 个条目，包括旧客户端和普通分享。其他上传的 Office 文档按服务端上传上限和 10,000 个条目检查。Skill 工作簿沿用原有独立限制。

项目群回归用例在临时数据库与模型替身上验证授权、阅读、转存、接手和交付。可运行 `npm test -- test/project-*.test.ts test/documents/ test/model-connections.test.ts`。

## Agentic RAG 问答闭环

`POST /api/v1/knowledge/ask` 的 `auto` / `deep` 模式先用模型规划必要事实和子查询，再在权限范围内执行混合检索。证据不足时补检，默认合计最多 3 轮（含初检）、8 个查询。跨查询结果通过 RRF 融合，受全局文档多样性和 10,000 token 证据预算约束。显式 `fast` 只检索一轮。

答案由原子 claim 组成。每条 claim 必须绑定原文引用，并依次通过本地数字/单位/条件/否定硬校验和模型语义蕴含校验；验证器还会检查全部必要事实是否完整覆盖。一次受约束修复仍失败时返回原文抽取，不返回未经验证的生成结论。模型规划、审查或 JSON 输出不可用时会降级到确定性规则，权限过滤与拒答边界保持不变。

## 本地启动

使用 Node.js 22（至少 22.13）。处理视频或超过 20 MiB 的音频还需系统安装 `ffmpeg`。

```bash
cp .env.example .env
# 在 .env 中取消注释并填写 JWT、主密钥和管理员密码
npm ci
npm --prefix web ci
npm --prefix web run build
node --env-file=.env --import tsx src/server.ts
```

生产式本机启动可使用 `./start.sh`。脚本每次都会构建服务端与管理后台，避免代码更新后继续运行旧的 `dist`。`./restart.sh` 会先构建并校验配置，成功后才停止旧进程。

打开 [本地管理后台](http://localhost:8787)。首次空库必须设置 `ECHO_ADMIN_PASSWORD`（至少 8 位）。以普通 HTTP 在内网访问时，将 `ECHO_COOKIE_SECURE` 设为 `false`。前端热更新方式见[前端 README](web/README.md)。

## 模型配置

登录管理后台，打开「模型服务 → 连接与配置」。模型设置保存在 SQLite 中，密钥用服务端主密钥加密。各区域独立保存并立即生效。测试连接会实际调用上游。测试草稿不会保存更改，已保存连接的测试结果按区域记录。

| 区域 | 配置要点 |
|---|---|
| 主模型 | 填写上游 Base URL、模型名称与密钥。项目可选模型共用该连接，只有默认模型按网关单价估算费用。连接测试验证文字，项目群图片能力通过单独的图文验证确认。 |
| 语义检索 | 填写完整的嵌入接口地址（如 `https://example.com/v1/embeddings`）、模型名及可选密钥。向量固定为 1024 维。切换模型或从模拟向量切换到真实服务后，须在文档库重建索引。 |
| 检索精排 | 填写完整的精排接口地址（如 `https://example.com/v1/rerank`）、模型名及可选密钥。可关闭并保留连接设置。 |
| 高级设置 | 配置独立知识库图片理解、OCR、音视频转写、转写超时与生产就绪要求。可显式选择支持图文的主模型。独立图片服务用 multipart 字段 `image`，OCR 用 `file`。独立转写支持 `/audio/transcriptions` 和 `/speech_to_text`。 |
| 客户端接入 | 网关中可启用图像生成、语音合成与客户端音频转写，分别指定模型名称，共用主模型的地址和密钥。 |

**旧部署升级** 请使用原数据库和原 `ECHO_MASTER_KEY`，第一次启动时保留旧环境变量与密钥文件。系统自动导入旧的模型地址、模型名、项目模型列表、密钥和就绪要求，优先保留原数据库生效值。迁移完成后，重启不会再读取模型环境变量或密钥文件，清空配置也不会恢复旧值。确认配置和实际连接均正常后可移除旧模型变量和旧模型密钥文件。请勿移除系统主密钥。还原旧版历史时保留当时尚未纳入历史的独立服务地址和密钥。

## 关键配置

| 配置 | 用途 |
|---|---|
| `ECHO_JWT_SECRET` / `ECHO_MASTER_KEY` | JWT 签名与服务端凭据加密；必填。 |
| `ECHO_AGENTIC_MAX_ROUNDS/QUERIES/REASONING_TIMEOUT_MS/GENERATION_TIMEOUT_MS` | Agentic 检索最大轮次、总查询数、规划/审查与答案生成超时；默认 `3/8/15000/60000`。 |
| `ECHO_ANTIVIRUS_*` | ClamAV 地址、超时及是否故障关闭。 |
| `ECHO_BACKUP_DIR/INTERVAL_HOURS/RETENTION` | SQLite 在线备份目录、周期和保留份数。 |
| `ECHO_CORS_ORIGINS` | 跨域白名单；留空只允许同源。 |
| `ECHO_COOKIE_SECURE` | HTTPS 部署使用 `true`，纯 HTTP 内网入口使用 `false`。省略时在 `NODE_ENV=production` 下启用 Secure Cookie。 |
| `ECHO_TRUST_PROXY_HOPS` | Fastify 前可信反向代理层数；直连为 `0`，单层 Nginx/Caddy 为 `1`。不要填写不受控的代理层数。 |
| `ECHO_SLIDE_RENDER_SOCKET` | Compose 叠加 `deploy/docker-compose.slide-render.yml` 后自动注入，主服务通过专用 Unix 套接字连接无网的 `slide-renderer`。连接失败时保留结构解析和允许的内嵌图识别。 |
| `ECHO_SLIDE_RENDER` | 旧版可选构建参数，默认 0。仅在已验证支持非特权用户命名空间的容器内安装本机转换工具，独立渲染容器无需设置。 |
| `ECHO_SOFFICE_PATH` | macOS 本地验证可指定受信任的 LibreOffice 可执行文件，默认使用 `/Applications/LibreOffice.app/Contents/MacOS/soffice`，通过 sandbox-exec 禁用联网。 |
| `ECHO_DEBIAN_MIRROR` | Dockerfile 构建参数；受限网络下替换 Debian 源地址，例如 `http://mirrors.aliyun.com/debian`。 |
| `ECHO_DISABLE_LOGIN_THROTTLE` | 仅 `eval`/CI 用，设为 `1` 关闭登录限流；生产保持默认关闭。 |
| `ECHO_ACCESS_TTL` / `ECHO_REFRESH_TTL_MS` | access token 有效期（默认 `1h`）与 refresh token 有效期（默认 30 天）。 |

JWT、主密钥和管理员密码均支持对应的 `*_FILE`，用于 Docker/Kubernetes secrets。完整字段见 [.env.example](.env.example) 与 [.env.production.example](.env.production.example)。

## Docker 生产部署

已运行的项目群要升级 PPTX 整页渲染，请按[项目群服务端升级说明](docs/echo-project-deployment.md)操作。下面是新装基础服务的示例。启用整页渲染后，在原 Compose 参数最后保留 `-f deploy/docker-compose.slide-render.yml`。检查 `/api/v1/health` 的 `slideRender.status` 为 `ready`，管理员也可在「系统管理 → 运行与备份」立即自检。

Compose 从当前目录的 `.env` 读取完整服务端配置；`.env.production` 仅提供 Compose 变量（域名、端口、镜像源等）。`.env` 中的 JWT、主密钥和管理员密码应保持注释，由 `deploy/secrets/` 提供；直接填写的值会优先于 secret 文件。更新服务时应同步完整的 `.env` 文件并重新创建容器。

```bash
cp .env.example .env
cp .env.production.example .env.production
# 替换 .env.production 中的部署地址
ECHO_BOOTSTRAP_ADMIN_PASSWORD='使用强密码' \
  ./deploy/init-secrets.sh
docker compose --env-file .env.production up -d --build
```

生产镜像内置 ffmpeg。容器存活检查允许管理员在空库启动后访问页面。正式接入流量前应检查 `/api/v1/health` 的 `models.productionReady` 和 `readinessReasons`，并验证所需的图片、扫描 PDF、音频和视频上传。备份写入可持久化的 `echo_backups` 命名卷，数据库迁移前还会额外自动创建快照；正式灾备应再把该卷定期同步到异机或对象存储。

如果是不出公网的纯 HTTP 内网部署（不要 Caddy 反代、不做 TLS），用 `deploy/docker-compose.direct.yml` 作为 overlay：

```bash
ECHO_PUBLIC_PORT=8787 \
ECHO_DEBIAN_MIRROR='http://mirrors.aliyun.com/debian' \
docker compose --env-file .env.production \
  -f docker-compose.yml -f deploy/docker-compose.direct.yml \
  up -d --build
```

该 overlay 会显式设置 `ECHO_COOKIE_SECURE=false` 并把服务端直接以 HTTP 暴露在 `ECHO_PUBLIC_PORT`（默认 8787）。**纯 HTTP 模式必须同步关闭 secure cookie**，否则浏览器不会回写 refresh token，管理后台每次重启会话都会失效；CSP 的 `upgrade-insecure-requests` 在直连模式下也会被服务端关掉，避免同源脚本被改写成 HTTPS 请求导致白屏。

### 主机 Nginx + IP 地址 HTTPS

内网没有域名时，可使用私有 CA 签发包含 IP SAN 的证书，让主机 Nginx 在 `8787` 终止 TLS，容器只暴露到回环地址：

```bash
docker compose --env-file .env.production \
  -f docker-compose.yml -f deploy/docker-compose.nginx.yml \
  up -d --build
sudo install -m 0644 deploy/nginx-echo-agent-server.conf \
  /etc/nginx/sites-available/echo-agent-server-https
sudo ln -s /etc/nginx/sites-available/echo-agent-server-https \
  /etc/nginx/sites-enabled/echo-agent-server-https
sudo nginx -t && sudo systemctl reload nginx
```

证书放在 `/etc/nginx/ssl/echo-agent-server/server.crt`，私钥放在同目录的 `server.key`。证书必须包含实际服务器 IP 的 `subjectAltName`；每台浏览器所在设备需信任签发它的私有 CA。Echo Agent Desktop 可将该 CA 作为 PEM 编译进组织服务专用 HTTP 客户端，信任范围不会扩展到其他请求。

## 验证

```bash
npm test
npm run build
npm --prefix web test
npm --prefix web run build
```

根目录 Vitest 运行 `test/` 下的后端用例（包括 `test/e2e/`），前端在 `web/` 独立运行 jsdom 测试。CI 还运行 150 条 HTTP 检索评估，校验权限泄漏、召回、精确率、证据支持、相关性、无结果和延迟，并上传 `eval/reports/`。本地运行方法见[检索评估说明](eval/README.md)。

健康检查为 `GET /api/v1/health`。`models.productionReady` 表示部署要求均满足；`models.readinessReasons` 给出缺失能力，`models.chat.source` 会显示主模型的配置来源。

## 组织知识与模型服务管理控制台

管理端采用浅色界面、低饱和度蓝色和统一的表单与数据列表。工作台集中展示全组织的模型用量、活跃用户和 Token 排名。
Web 后台仅限管理员登录，用于服务配置、成员管理、安全检查和全组织用量治理。
知识维护人和成员通过 Echo Agent 桌面端使用服务，不可登录此后台；既有客户端
认证、知识提交、配置同步与模型代理接口继续保留。此版本不包含企业身份接入。

自动检查、异常、发布和拦截结果可在「系统管理 → 安全与隔离」中查看。知识资产下设文档库和技能库。用户密钥须明确选择所属用户。
后台使用独立的 `/api/v1/admin/auth/*` 登录、续期、登出与身份校验接口及 HttpOnly
Cookie，服务端实时核验管理员角色；旧后台路径会引导到对应管理页面。

- **知识管理**：逻辑文档与版本历史、原文预览、元数据维护、新版本上传、手动切换
  已就绪版本、批量上传/重建/下线、按服务器实际能力限制上传格式；技能版本、扫描报告、文件预览、分发策略、
  回退与停用。异步检查和撤回使用数据库租约，防止重复发布。
- **模型服务**：保存并热加载上游配置，实际连接测试，配置历史恢复；下发服务器
  Base URL 和独立用户/设备密钥，支持撤销及多密钥按用户汇总。真实上游 Key 不再
  下发。访问密钥仅能调用模型网关，不能访问知识或管理接口。
- **用量治理**：用户排名、部门历史归属、场景/模型分布、每日趋势、调用明细、CSV
  导出；组织/部门/用户/密钥的日、月、滚动窗口配额，以及 RPM、并发与费用控制。
  空限额表示不限，0 表示禁止；提醒和拦截可分别配置。
- **知识运营**：自动安全检查、处理任务重试、客户端联系和安装回执、可筛选分页审计、运行能力与完整备份。

### 客户端与上游配置

在「模型服务 → 连接与配置」保存上游 Base URL、模型和密钥，并执行连接测试。
客户端地址默认使用当前请求的服务器地址；通过代理或域名部署时，在「网关与计价」
显式设置对外地址，例如：

```text
https://10.132.19.82:8787/api/v1/llm/v1
```

桌面端继续调用登录后的 `GET /api/v1/client/model-config`，响应字段保持
`chatProvider / chatModel / chatBaseUrl / chatKey`；其中 URL 和 Key 现在属于服务器网关。
同一用户设备复用自己的有效密钥，撤销后重新同步会生成新密钥。手动创建的密钥只在
创建响应中展示明文。密钥由安全随机数生成，格式为 **32 位大写十六进制**；不使用
可由用户名推算的 MD5。数据库同时保存查询摘要和用于设备重同步的加密密文。
停用账号、重置密码、撤销全部会话或对应设备会使相关凭证失效，历史账本保留。

兼容入口如下；除 Chat 外需在管理端明确启用，上游也必须支持对应协议：

| 能力 | 服务器路径（相对 Base URL） |
| --- | --- |
| 对话 / 工具调用 / SSE | `/chat/completions` |
| 模型列表 | `/models` |
| Responses | `/responses` |
| Anthropic Messages | `/messages` |
| 图像生成 | `/images/generations` |
| 语音合成 | `/audio/speech` |
| 音频转写（multipart） | `/audio/transcriptions` |

图像、合成语音、转写可分别配置模型名。客户端不能覆盖管理员指定的模型，文本请求
受单次输出上限控制。归纳、回答、嵌入、精排、OCR、图像理解和文档处理中的真实上游
调用也进入同一账本；重试按真实调用次数记录，外层工作流不重复计量。

网关按已配置的上游地址转发兼容请求，读取流式用量并幂等入账。实际 Token 排名使用规范化输入与输出，包括供应商报告的实际 Token。

### 统计与配额口径

- 实际总量为规范化输入和输出；缓存读取/写入、推理量单独保留，避免重复加总。
  OpenAI 缓存读取包含在输入内；Anthropic 将未缓存输入与缓存字段归一后计入输入。
- 未返回用量是 `unknown`，中断或不完整字段是 `partial`；不以 0 代替。流式请求
  要求最终 usage。费用按调用时的价格快照估算，多币种分别展示；缺价显示未知，
  缓存写入没有独立价格时不生成失真的费用估算。
- 配额在 SQLite 事务内预留，返回后按实际量结算；未知调用保留预留并可由管理员
  根据上游记录核对。预留为估算，**不承诺供应商账单绝不超限**；实际消耗即使超出
  预留也完整保留。费用规则要求价格可计算、币种一致，历史未定价调用需先核对。
- 日/月周期按北京时间；调用按开始时间归属。部门名称和用户标识在调用时快照，
  后续调岗、改名或轮换密钥不改写历史。排名只使用实际量，未结算数另列。
- 不在账本保存完整提示词和回答。知识问答、引用和反馈统计与 Token 消耗分开展示。

### 客户端状态与策略

旧桌面端可直接使用网关配置与用量统计。可选的
`POST /api/v1/client/heartbeat` 接收版本、平台、设备名称、策略版本、模型配置版本和
技能安装/移除/失败回执。设备 ID 绑定当前登录会话，不能冒充另一台设备。
没有心跳或安装回执的旧客户端明确显示“未上报/未确认”；配置下载不视为安装成功。
离线客户端的撤销、技能和策略变化在重新连接或租约到期后应用。策略历史恢复会签发
更高版本，保留客户端防回退规则。

### 完整备份与恢复

「运行与备份」下载数据库与原始资产的完整 ZIP，含逐文件 SHA-256 清单；生成和恢复
均检查数据库引用的资产是否齐全。恢复工具检查文件哈希、SQLite 完整性与安全路径，
只写入**新的空目录**，不会覆盖现有部署。

```bash
npm run backup:restore -- /absolute/echo-backup.zip /absolute/new-restore --verify-only
npm run backup:restore -- /absolute/echo-backup.zip /absolute/new-restore
```

停服后将 `ECHO_DB_PATH` 指向新目录的 `echo.db`，将 `ECHO_STORAGE_DIR` 指向新目录的
`storage`。原部署的 `ECHO_MASTER_KEY`、JWT 密钥、环境服务地址及外部服务配置需
另行保留；更换主密钥会使原加密凭证和签名身份不可恢复。原有定时数据库备份继续
保留，完整 ZIP 用于包含原始文件和技能包的恢复。

升级前生成并验证完整备份。沿用现有 `./restart.sh` 或 Docker Compose 更新流程。
服务启动时按顺序应用待执行的迁移，已有数据库会在迁移前创建 SQLite 快照。

切换网关后，应让已登录的桌面端重新登录或重新启动以同步新配置；此前直连上游的
历史请求不能补做可靠的逐用户归因。旧版本曾下发真实上游密钥，因此完成客户端
切换后应在供应商端轮换旧密钥，并在服务器保存新密钥，使已缓存的旧凭证失效。


### 自动安全检查与发布

共享发布无需人工审批。成员显式选择自己有权访问的团队或组织空间后，文档通过病毒和主动内容检查即可入库，技能通过包结构、路径、病毒、危险命令和疑似凭证检查后自动签名发布。个人内容不会自动共享；客户端执行权限继续生效。

“安全检查”提供文档和技能的检查记录、引擎报告、拦截原因及重新检查操作。检查不通过的内容保持隔离；必需的病毒引擎不可用时不会发布，后台自动重试。新版本会重新扫描历史待处理记录，恢复未完成的自动发布，已停用技能及失去权限的提交不会被重新启用。文件入库后的解析、索引状态仍在“处理任务”中查看。

迁移 `012_automatic_publication.sql` 保留历史数据与客户端接口；响应中的 `approved` 兼容既有客户端，表示已通过发布流程，不代表人工审批。旧 `/review` 页面跳转到安全检查，管理端不再提供人工通过、退回按钮。危险特征的静态检查不能覆盖所有行为，技能运行继续遵守桌面端授权。


### 管理工作流与状态口径

组织文档的“可检索”同时包含完整索引、部分语义索引和仅关键词三种情况。知识工作区列表返回 `chunkCount` 与 `vectorChunkCount`；`keywordOnly` 筛选及 `documentKeywordOnly` 只统计全文索引就绪且完全没有向量的降级文档，`semanticPartial` 筛选及 `documentSemanticPartial` 统计仍有部分向量的降级文档。两类互不重叠，并遵守授权范围、密级和当前文档版本限制。重建完成后，文档仍可检索，对应降级统计归零。

管理端按「工作台、知识资产、成员与设备、模型服务、系统管理」五个一级入口组织。
成员详情集中呈现共享知识权限、接入指引、用量、适用配额、密钥及设备；个人知识不在后台展示。
旧地址 `/quality`、`/maintenance` 和 `/search` 均跳转至工作台。既有 API 保持兼容。

- 在「成员与设备 → 成员管理」的操作列或成员详情页，管理员可删除其他组织成员，包括已禁用的账号。如需暂时停止访问，可在「编辑」中禁用账号。
- 如果成员仍负责协作项目，在删除弹窗中选择一位已启用的成员（可选自己），点击「交接并删除」。接手人会成为这些项目的负责人并获得项目管理权限。项目和历史记录保留，个人空间不会移交。原负责人无需登录，交接和删除在同一事务内完成。
- 确认删除后，系统立即撤销该成员的会话和访问密钥，解除部门、分组和项目成员关系，清除个人及密钥配额。删除采用软删除，保留历史贡献、用量和审计记录。后台无法恢复已删除的账号，重新使用相同用户名会创建独立账号。
- 安全检查失败且已阻止发布的内容默认列为已隔离，不作为永久待办。管理员可记录待跟进、确认隔离或归档；这些操作从不改变扫描结论或放行内容。检查服务故障及超时队列另列为需恢复异常。
- 模型配置先保存上游再进行真实连接验证。验证结果绑定配置版本，配置变更后的旧验证不会作为当前成功状态。引擎已配置与上游实际可用分别呈现。
- Token 排名只纳入已知实际用量，同一成员改名后仍合并统计。未知量显示待核对，不计作零消耗；趋势不为只有未知量的日期绘制零值。界面展示账本统计起点与结算覆盖率。
- 工作台与「用量与排名」共用模型调用账本。默认显示近 30 天，可切换到近 7 天或本月。本月从北京时间月初零点算起。「查看全部」保留所选周期。
- 活跃用户为周期内调用过模型的当前启用账号，同一账号只计一次。用户使用率为活跃用户数除以启用账号总数。
- 用户榜和部门榜均排除已删除账号，历史总量、趋势和调用明细仍保留这些账号的用量。用户榜显示当前所属部门。部门榜按调用时的部门归属统计，人均消耗为该部门已知 Token 消耗除以去重后的调用人数。系统任务和未分配部门的用量仍计入总量，可在「用量与排名」中查看。
- 新版桌面端按服务器声明的协议每 60 秒上报心跳；模型应用和技能安装/移除/失败回执来自本地实际提交结果。部分回执明确标识，未上报的旧客户端不视为离线或已应用。现有安装版需要更新客户端才能增加这些回执。
- 数据库周期快照与包含原始资产的完整备份分别展示。完整备份生成记录不等同于已异地保存或已完成恢复演练。
- 管理端入口 HTML 不缓存；不存在的静态资源返回真实 404。页面分块加载失败时提供刷新恢复入口。

## 许可证

本项目原创代码采用 [GNU Affero General Public License v3.0（AGPL-3.0-only）](LICENSE)。

第三方组件保留各自的许可证。此前已按其他许可证授予的权利不受本次更新影响。
