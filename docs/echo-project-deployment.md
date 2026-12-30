# EchoPilot 项目群服务端升级说明

适用于已运行的 `fuyuxiang/echo-agent-server`。本轮修复 PPTX 空目录误判，为 Docker 增加无网渲染容器，并在服务端和管理后台提供整页转图自检。原库已为 **36** 时没有新增迁移。无需更新桌面端、重建项目、重新导入知识库或更换密钥。

**已部署上一版的同事**请完成第 1 节备份与版本核对，按第 2 节核实已有开关和视觉配置，按第 3 节选择原部署方式，最后执行第 4 节自检。只升级 PPTX 时保留任务附件、网络检索及其他无关配置。不要执行首次安装或密钥初始化脚本。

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
release=fbb9943bd93e9394942442a703b57330dcd32480
test "$(git branch --show-current)" = main &&
  test -z "$(git status --porcelain)" &&
  git merge-base --is-ancestor HEAD origin/main &&
  git merge-base --is-ancestor "$release" origin/main &&
  git diff --exit-code "$release" origin/main -- . ':(exclude)docs/**' &&
  git merge --ff-only origin/main
git rev-parse HEAD
```

`fbb9943` 是含自检脚本的代码基线，允许其后的说明文档提交。请确认 HEAD 等于已核验的 origin/main。旧库启动时会自动补齐 034（群分析授权）、035（任务附件）和 036（页面处理与恢复）。此前为 033 的库应升级到 **36**。禁止重复手工执行 SQL。自动迁移前快照仅含数据库，完整备份仍需保留。

---

## 2　配置功能和组织模型

核对服务器原有的 **`.env`**，避免重复定义。下面列出项目群全量配置，默认均关闭。本次整页识别只要求前两项为 `true`，第三项维持现网值。Compose 的 `.env.production` 提供域名、端口等部署参数。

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

**PPTX 整页识别** 需要视觉模型及隔离渲染环境。Docker 使用下文的 `slide-renderer`。旧构建参数 `ECHO_SLIDE_RENDER=1` 只能安装本机转换工具，容器内仍可能无法启动 bubblewrap。新方式无需这个参数，也无需调整宿主机权限。禁止使用特权模式、额外授权或放宽 seccomp。

**公开检索** 默认关闭。仅在组织已批准服务后配置 `ECHO_PROJECT_SEARCH_URL`（HTTPS）及所需的 `ECHO_PROJECT_SEARCH_KEY_FILE`。将密钥文件以只读方式挂入容器，变量填写容器内可读路径。检索只发送用户确认过的公开搜索词。

---

## 3　构建并切换服务

### 方式 A　原有 Docker Compose 部署

在原部署目录的同一个 Bash 会话执行。沿用原 Compose 项目名、叠加文件、端口和数据卷。如原先用了 `-p`，把相同参数加进数组。默认 Caddy 不加叠加文件，主机 Nginx 或内网直连按原部署仅取消对应一行的注释。

```bash
dc=(docker compose --env-file .env.production -f docker-compose.yml)
# dc+=(-f deploy/docker-compose.nginx.yml)
# dc+=(-f deploy/docker-compose.direct.yml)
dc+=(-f deploy/docker-compose.slide-render.yml)
"${dc[@]}" config --quiet
"${dc[@]}" ps
old_api=$("${dc[@]}" ps -q echo-server)
test -n "$old_api"
docker inspect "$old_api" --format '{{.Image}} {{range .Mounts}}{{.Name}}->{{.Destination}} {{end}}'
```

确认能看到原服务，原 `clamav` 健康，原数据卷挂载到 `/app/data`，备份卷挂载到 `/app/backups`。若看不到原服务或卷，停止切换并核对项目名。禁止执行 `down -v`。记录旧镜像 ID，构建前给旧镜像加唯一回退标签。请将新增的叠加文件写入今后的发布命令，防止下次部署丢失套接字。

按顺序执行，任一步失败就停止。先让渲染容器初始化专用卷，验证其健康后重建 API。渲染容器不联网、不挂载业务数据和密钥，使用 UID 1000、只读根文件系统和临时目录。主服务只读挂载通信卷，叠加配置自动设置 `ECHO_SLIDE_RENDER_SOCKET=/run/echo-slides/render.sock`。不要把这个地址写入原生部署的环境变量。

```bash
old_tag="echo-agent-server:before-slides-$(date +%Y%m%d%H%M%S)"
docker image tag "$(docker inspect "$old_api" --format '{{.Image}}')" "$old_tag"
echo "$old_tag"
"${dc[@]}" build slide-renderer echo-server
"${dc[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 slide-renderer
"${dc[@]}" up -d --no-deps --no-build --force-recreate \
  --wait --wait-timeout 180 echo-server
"${dc[@]}" ps
"${dc[@]}" exec -T echo-server node --input-type=module - --docker < deploy/check-slide-render.mjs
```

只执行 restart 不会加载新的容器环境变量。重新创建服务后另从原对外地址检查反向代理和登录。若构建失败，保留原实例，排查后再切换。

### 方式 B　原生 Node.js 22 部署

仅用于原先直接运行 Node 的环境。优先在独立发布目录构建并沿用原进程管理器和绝对数据路径。若使用仓库脚本在原目录升级，先停服，因 `npm ci` 会替换在用依赖。布尔值按示例填写，不加引号。需安装项目锁定的依赖，包括 `@napi-rs/canvas`。Linux 以服务用户核对 `/usr/lib/libreoffice/program/soffice`、`/usr/bin/bwrap`、Impress 和中文字体，确认运行环境允许非特权用户命名空间。macOS 使用 `sandbox-exec` 和 LibreOffice，可通过 `ECHO_SOFFICE_PATH` 指定可执行文件。确认 `.env`、存储目录、模型目录及原密钥不变。

```bash
./stop.sh
npm ci --no-audit --no-fund
npm --prefix web ci --no-audit --no-fund
npm run build:all
node --env-file=.env -e 'import("./dist/config.js").then(m => m.loadConfig())'
ECHO_SKIP_BUILD=1 ./start.sh
node --env-file=.env deploy/check-slide-render.mjs
```

原生示例使用默认监听端口，按现网修改。使用 systemd 等托管时，改用原服务管理命令和 `npm run build:all`，不要再启动第二个实例。

---

## 4　验收与回退

### PPTX 升级必查

第 3 节最后的 `deploy/check-slide-render.mjs` 读取本机正在运行的 API。首次查询可能是 `checking`，脚本会轮询约 45 秒。退出码 0 表示所有 `checks` 均为 true。退出码非 0 时先处理失败项，保留脱敏结果。还要通过原对外地址检查 `/api/v1/health`，确保代理指向同一版本。多个副本要逐个核对。

- 必须看到 `slideRender.status=ready`、`code=ok` 和本次启动后的 `checkedAt`（毫秒）。自检用内置 PPTX 验证转换、页数、转图和像素内容，不读取群文件、不调用模型。容器健康和 `ok=true` 仅代表服务存活。
- `models.vlm.configured=true` 只确认配置存在。真实视觉识别需另用获准的测试项目验证。没有发送授权时停在服务自检，并注明「真实模型待验」。
- 转图结果通常缓存 10 分钟，繁忙时 15 秒后可重检。修正后可在管理后台「系统管理 → 运行与备份 → PPT 整页渲染」点击「立即自检」，或由管理员调用 `POST /api/v1/admin/slide-render/check`，再执行脚本。不要把登录凭证写入报告。

| 现象或错误码 | 排查方式 |
| --- | --- |
| 缺失 `slideRender` 或 `disabled` | 核对流量入口、镜像提交和两个分析开关，改环境后重新创建 API |
| `worker_unavailable`、`worker_protocol` | 核对两容器均运行、挂载同一通信卷、UID 1000 可连接、套接字路径正确且两个镜像版本匹配 |
| `worker_busy`、`conversion_timeout`、`temporary_storage` | 稍后复检，检查 CPU、内存和临时空间，检查容器有无 OOM 或重启 |
| `office_missing`、`sandbox_missing`、`sandbox_denied` | Compose 首先检查叠加文件是否生效。原生部署核对 Impress、沙箱和服务用户权限 |
| `conversion_failed`、`missing_pdf`、`pdf_invalid`、`page_count_mismatch`、`raster_failed` | 核对内置样本、转换依赖和画布依赖。若仅个别文件失败，另查可见页、格式和大小 |
| 转图通过，群里仍提示未核对 | 查看具体页码和原因。外链、真实嵌入对象、宏、隐藏对象仍会阻止转换。视觉未配置、超时、内容为空、额度或本轮图片数不足会分别提示 |

Compose 排查可在原 Bash 会话查看以下结果。只在本机检查日志，回报时移除业务内容。

```bash
"${dc[@]}" ps
"${dc[@]}" logs --tail=60 slide-renderer
"${dc[@]}" exec -T echo-server sh -c 'id && test -S "$ECHO_SLIDE_RENDER_SOCKET"'
"${dc[@]}" exec -T slide-renderer sh -c 'id && test -S /run/echo-slides/render.sock'
```

### 恢复流量前的检查

- `GET /api/v1/health` 应返回 `ok=true`、`schemaVersion=36`、`models.productionReady=true`、`models.readinessReasons=[]`、`models.chat.configured=true`。使用视觉时检查 `models.vlm.configured`，只用 OCR 检查 `models.ocr.configured`。Compose 还需 `models.antivirus.available=true`。看不到旧用户、项目或原文件时立即停写并核对卷。
- 用包含本轮改造的桌面构建登录组织，刷新项目能力。桌面仓库提交应包含 `eee3822a7` 和上游 `714507060`，仅凭 2.1.4 版本号无法判断。查看已认证的 `GET /api/v1/projects/capabilities` 响应中的 `data`。

| 字段 | 启用全套功能时的预期 |
| --- | --- |
| `projectEchoAnalysis`、`projectEchoDocuments` | 均为 true，`projectEchoRevision` 为正整数 |
| `projectEchoVision` | vision 支持图片理解，ocr 仅识字，none 无法识图 |
| `projectTaskChatFiles` | 为 true。仅有 `projectChatFiles` 代表可以分享文件 |

### 在测试项目验收

本次补丁优先执行第 2 项。使用已获授权的模拟材料，勾选附件和「逐项分析」，提问「@Echo 请按页说明标题、图形位置、图片中的数字和编号」。核对非空可见页均进入整页识别，图形位置与原件相符。普通提问会优先渲染含图或图表的页。首次部署全套功能时再检查其余项目。

1. 普通分享截图不触发分析。另发一张有唯一编号和图形的测试截图，提及 @Echo，明确勾选图片并询问编号和形状。核对答案与接收服务。模型配置变化返回 409 时刷新后重新确认。
2. 发送含标题、图片、隐藏页和备注的 PPTX，选中并按页提问。核对文字、图片、可见页码和缺失提示。隐藏页及备注不应出现。每条消息新上传合计最多 5 MiB，每轮最多选 10 项，合计最多识别 12 张图片或渲染页。更多页面可指定范围补读。
3. 换到另一个测试项目，确认无法引用前一项目的截图或记忆。单独授权本人上传的文件给本人负责的团队任务，核对设备和清单。撤回后新领取应失败。历史分享不自动授权，已交付内容无法远程收回。

### 回退及交接

**仅回退本轮补丁**时，若原库和现库均为 36 且期间没有其他迁移，保持原项目名、数据卷和密钥。构建失败且尚未切换时保留原服务。需要撤销切换时，用第 3 节记录的旧镜像标签恢复原服务镜像和原 Compose 参数，恢复升级前的配置，按原方式仅重建 API 并核对健康状态、原项目及附件。确认不再使用新增渲染容器后才停止它。原生部署切回原发布目录和服务配置。不要关闭原已启用的项目功能。

若仅需临时停用独立渲染，可恢复原 Compose 参数去掉本次叠加文件，确认没有残留的 `ECHO_SLIDE_RENDER_SOCKET`，再重建主服务。缺少可用本机渲染环境时仍能解析结构和允许的内嵌图。

若跨数据库版本降级，先停写并另存升级后的数据。将升级前完整备份恢复到新空目录，配套恢复原代码、配置与密钥。Compose 需切换到含原 `echo.db` 和 `storage/` 的恢复卷。核对并处理备份后的新增数据，禁止让旧程序直连已升级库。

交接时回报实际提交号、部署方式、数据库版本、脚本退出码和脱敏输出、对外健康状态、整页渲染及真实视觉测试结果，列明失败或未测项。不要转发密钥、登录令牌、完整日志或真实群文件。
