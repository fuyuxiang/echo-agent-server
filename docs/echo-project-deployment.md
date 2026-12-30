# EchoPilot 项目群服务端升级说明

适用于已运行的 `fuyuxiang/echo-agent-server`。本次更新需要重新构建服务端、迁移数据库并启用功能。先升级服务端，再让用户更新桌面端。无需重建项目、重新导入知识库或更换密钥。

## 1　升级前检查

- 记录现网 Git 提交、镜像 ID、服务地址、数据库版本和原启动方式。确认当前数据库、原始文件、备份卷路径及剩余空间。安排维护窗口，暂停写入和新的任务派发，等在途任务结束。
- 在管理后台「运行与备份」下载含数据库和原始资产的完整 ZIP，异机保存。另行安全备份原 `.env`、`.env.production`、`deploy/secrets/`、主密钥、JWT 密钥、证书和自定义部署配置。不要重新生成密钥。
- 在有足够空间的隔离环境，使用已构建的同版服务验证完整 ZIP。下方路径需替换。核验失败或无法生成完整包时，先停服，对数据库及其配套文件、原始资产和配置做一致性备份并验证可恢复，再继续。

```bash
npm run backup:restore -- /backup/echo.zip /restore/new-empty --verify-only
```

### 核对服务端代码

在原服务端仓库的 `main` 分支执行。远端应为 `fuyuxiang/echo-agent-server`，工作区应干净。请逐条执行并检查结果。若有本地修改、分叉或额外的运行代码变更，先停下核对，不要强制覆盖。下文命令使用 Bash，任一步失败均暂停后续操作。

```bash
git remote get-url origin
git status --short --branch
git fetch origin main
release=40198e631d29c63866ca97028f49d8cbc3bbd480
git merge-base --is-ancestor "$release" origin/main &&
  git diff --exit-code "$release" origin/main -- . ':(exclude)docs/**' &&
  git merge --ff-only origin/main
git rev-parse HEAD
```

`40198e6` 是本次功能代码基线，允许其后的说明文档提交。启动时自动执行 034（群分析授权）、035（任务附件）和 036（页面处理与恢复）。此前为 033 的库应升级到 **36**。禁止重复手工执行 SQL。自动迁移前快照仅含数据库，完整备份仍需保留。

---

## 2　配置功能和组织模型

编辑服务器原有的 **`.env`**，逐项修改或补齐，避免重复定义。示例启用全部三项，默认均关闭。Compose 的 `.env.production` 仅提供域名、端口等部署参数。

```dotenv
ECHO_PROJECT_ANALYSIS=true
ECHO_PROJECT_ANALYSIS_DOCUMENTS=true
ECHO_PROJECT_TASK_CHAT_FILES=true
```

| 开关 | 功能与依赖 |
| --- | --- |
| `ECHO_PROJECT_ANALYSIS` | 群内问答及选中截图分析。需组织聊天模型，识图另需视觉或 OCR。 |
| `ECHO_PROJECT_ANALYSIS_DOCUMENTS` | 解析选中的 PPTX、PDF 等文档。需同时打开第一项。 |
| `ECHO_PROJECT_TASK_CHAT_FILES` | 允许单独授权设备领取任务附件。独立开关，仅需图文问答时可保留关闭。 |

### 组织管理后台

1. 在「模型配置」核对可用的主模型、调用额度和接收服务。检查项目群是否允许 Echo 回答。个人客户端选择的模型无法决定项目群的识图能力。
2. 在「图片理解」配置独立视觉接口，或勾选「使用主模型理解图片」并确认主模型实际支持图文输入。独立接口接收 multipart 图片，返回 `caption` 或 `text`。先用无敏感信息的截图实测。
3. 仅配置 OCR 时只能辨认文字。若独立 OCR 与视觉服务主机不同，用户可单次授权在视觉结果为空时补识别。超时或服务错误不会自动转发给另一家服务。

### 可选能力

**PPTX 整页识别** 需要视觉模型及隔离渲染环境。第 3 节的构建参数可安装 LibreOffice Impress、bubblewrap 和中文字体。Linux 需允许非特权用户命名空间。若沙箱不可用，保留结构文字和可提取的内嵌图，可能遗漏布局或图表。不要为此启用特权容器。

**公开检索** 默认关闭。仅在组织已批准服务后配置 `ECHO_PROJECT_SEARCH_URL`（HTTPS）及所需的 `ECHO_PROJECT_SEARCH_KEY_FILE`。将密钥文件以只读方式挂入容器，变量填写容器内可读路径。检索只发送用户确认过的公开搜索词。

---

## 3　构建并切换服务

### 方式 A　原有 Docker Compose 部署

在原部署目录的同一个 Bash 会话执行。沿用原 Compose 项目名、叠加文件、端口和数据卷。如原先用了 `-p`，把相同参数加进数组。默认 Caddy 不加叠加文件，主机 Nginx 或内网直连按原部署仅取消对应一行的注释。

```bash
dc=(docker compose --env-file .env.production -f docker-compose.yml)
# dc+=(-f deploy/docker-compose.nginx.yml)
# dc+=(-f deploy/docker-compose.direct.yml)
"${dc[@]}" config --quiet
"${dc[@]}" ps
"${dc[@]}" build --build-arg ECHO_SLIDE_RENDER=1 echo-server
```

仅需基础解析时可去掉整页构建参数。确认上一步能看到原服务，原 `clamav` 健康，原 `echo_data` 挂载到 `/app/data`，`echo_backups` 挂载到 `/app/backups`。若看不到原服务或卷，停止切换并核对项目名。禁止执行 `down -v`。

```bash
"${dc[@]}" up -d --no-deps --no-build --force-recreate \
  --wait --wait-timeout 180 echo-server
"${dc[@]}" ps
"${dc[@]}" logs --tail=100 echo-server
"${dc[@]}" exec -T echo-server node -e '
fetch("http://127.0.0.1:8787/api/v1/health")
  .then(r => r.json()).then(j => console.log(JSON.stringify(j, null, 2)))'
```

只执行 restart 不会加载新的容器环境变量。重新创建服务后另从原对外地址检查反向代理和登录。若构建失败，保留原实例，排查后再切换。

### 方式 B　原生 Node.js 22 部署

仅用于原先直接运行 Node 的环境。优先在独立发布目录构建并沿用原进程管理器和绝对数据路径。若使用仓库脚本在原目录升级，先停服，因 `npm ci` 会替换在用依赖。布尔值按示例填写，不加引号。本次增加了 XML 和 CSV 依赖，不能跳过安装。确认 `.env`、存储目录、模型目录及原密钥不变。

```bash
./stop.sh
npm ci --no-audit --no-fund
npm --prefix web ci --no-audit --no-fund
npm run build:all
node --env-file=.env -e 'import("./dist/config.js").then(m => m.loadConfig())'
ECHO_SKIP_BUILD=1 ./start.sh
curl -fsS http://127.0.0.1:8787/api/v1/health
```

原生示例使用默认监听端口，按现网修改。使用 systemd 等托管时，改用原服务管理命令和 `npm run build:all`，不要再启动第二个实例。

---

## 4　验收与回退

### 恢复流量前的检查

- `GET /api/v1/health` 应返回 `ok=true`、`schemaVersion=36`、`models.productionReady=true`、`models.readinessReasons=[]`、`models.chat.configured=true`。使用视觉时检查 `models.vlm.configured`，只用 OCR 检查 `models.ocr.configured`。Compose 还需 `models.antivirus.available=true`。看不到旧用户、项目或原文件时立即停写并核对卷。
- 用包含本轮改造的桌面构建登录组织，刷新项目能力。桌面仓库提交应包含 `eee3822a7` 和上游 `714507060`，仅凭 2.1.4 版本号无法判断。查看已认证的 `GET /api/v1/projects/capabilities` 响应中的 `data`。

| 字段 | 启用全套功能时的预期 |
| --- | --- |
| `projectEchoAnalysis`、`projectEchoDocuments` | 均为 true，`projectEchoRevision` 为正整数 |
| `projectEchoVision` | vision 支持图片理解，ocr 仅识字，none 无法识图 |
| `projectTaskChatFiles` | 为 true。仅有 `projectChatFiles` 代表可以分享文件 |

### 在测试项目验收

1. 普通分享截图不触发分析。另发一张有唯一编号和图形的测试截图，提及 @Echo，明确勾选图片并询问编号和形状。核对答案与接收服务。模型配置变化返回 409 时刷新后重新确认。
2. 发送含标题、图片、隐藏页和备注的 PPTX，选中并按页提问。核对文字、图片、可见页码和缺失提示。隐藏页及备注不应出现。每条消息新上传合计最多 5 MiB，每轮最多选 10 项，合计最多识别 12 张图片或渲染页。更多页面可指定范围补读。
3. 换到另一个测试项目，确认无法引用前一项目的截图或记忆。单独授权本人上传的文件给本人负责的团队任务，核对设备和清单。撤回后新领取应失败。历史分享不自动授权，已交付内容无法远程收回。

### 回退及交接

优先将三项开关改为 `false`，移除本次新增的检索配置，撤销不再需要的设备授权。按第 3 节重新创建服务或重启原生进程，刷新客户端能力并复测旧群聊。保留新版程序、数据库和历史消息。

若必须降级，先停写并另存升级后的数据。将升级前完整备份恢复到新空目录，配套恢复原代码、配置与密钥。Compose 需切换到含原 `echo.db` 和 `storage/` 的恢复卷。核对并处理备份后的新增数据，禁止让旧程序直连已升级库。

交接时回报实际提交号、数据库版本、健康状态、识图模式、整页渲染实测结果和未通过项。不要转发密钥、登录令牌、完整日志或真实群文件。
