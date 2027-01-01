# EchoPilot 项目群服务端升级说明

适用于从旧版升级到数据库版本 42 的 `fuyuxiang/echo-agent-server`。本版支持群文件列表与转存、文档读取状态、仅主模型直读、逐文件阅读回执、摘要附件交办和执行接手恢复。先更新组织服务与启用的渲染容器，再更新桌面端。旧桌面仍能发文字和单独分享文件。V1 附件分析和向其他接收方授权的 V2 请求返回 409。

部署人员按第 1 节核对备份与代码，第 2 节确定本批开关，第 3 节按现网方式切换，第 4 节核验和回报。无需重建项目、重新导入知识库、初始化服务或更换密钥。真实模型验证会产生调用和费用，必须由获准的管理员发起。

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
release=$(git rev-parse origin/main)
test "$(git branch --show-current)" = main &&
  test -z "$(git status --porcelain)" &&
  git merge-base --is-ancestor HEAD origin/main &&
  git cat-file -e "$release:src/db/migrations/042_document_receipts.sql" &&
  git merge --ff-only "$release"
git rev-parse HEAD
```

请确认 HEAD 等于本次已核验的发布提交。按 `ls src/db/migrations/*.sql | tail -1` 核对该版本的目标库版本。服务启动时自动迁移，本次目标库版本为 **42**。037 增加读取状态和图文验证记录，038 建立群聊转存来源，039 处理旧授权和就绪项，040 固定任务来源版本，041 记录接手请求，042 记录阅读详情。不要手工执行 SQL。迁移前的自动快照只含数据库，完整备份仍需保留。

升级前清点未完成的附件分析、失败重试和延迟执行任务。迁移 039 会取消排队中、运行中或失败的旧附件分析，以及同状态下带旧 OCR 回退授权的请求。原消息、文件和历史回复保留，由发送者升级后重新选择材料。停掉旧工作进程后再开放写入。

---

## 2　配置功能和组织模型

核对现网 **`.env`**，同名键只保留一条。Compose 的 `.env.production` 提供域名、端口等部署参数。服务端用 `true` 和 `false`。桌面开关另行配置，不会随服务器下发。

以下示例用于群附件分析、群文件转存、回复交办和文档渲染均已获准的测试环境。群文件转存和从回复选择附件两个开关默认开启。分析、文档计划、主模型直读、Word 分页和任务附件总开关默认关闭。只需阅读文档时可保持任务附件和公开检索原值。仅升级兼容服务时可显式关闭转存、回复交办和分析，保留普通分享。

```dotenv
ECHO_PROJECT_ANALYSIS=true
ECHO_PROJECT_ANALYSIS_DOCUMENTS=true
ECHO_DOCUMENT_PLANNER=true
ECHO_DIRECT_DOCUMENT_VISION=true
ECHO_WORD_PAGE_RENDER=true
ECHO_SCOPED_FILE_INPUT=false
ECHO_PROJECT_CHAT_FILE_PROMOTION=true
ECHO_PROJECT_TASK_CHAT_FILES=true
ECHO_PROJECT_TASK_REPLY_FILES=true
```

| 灰度次序 | 操作 | 验收 |
| --- | --- | --- |
| A | 打开两个群分析开关及 `ECHO_DOCUMENT_PLANNER`，暂时关闭后两批能力 | 新端发送 V2。检查正文、指定页和接收方。V1 文字继续，附件分析应返回 409 |
| B | 打开 `ECHO_DIRECT_DOCUMENT_VISION`，重建 API。管理员按连接验证 | 主模型通过合成样本验证且本轮授予所需图片类型后方可接收图片。未验证时可选择仅文字授权 |
| C | 重建含 Writer 的渲染容器并打开 `ECHO_WORD_PAGE_RENDER` | 单独检查 Word、PPTX 和正文解析。只有服务端配置了隔离转换套接字才支持 Word 分页 |
| 文件输入试验 | 保持 `ECHO_SCOPED_FILE_INPUT=false` | 仅提供合成 PDF 的程序化对照试验，未放行真实连接和用户文件。不得向试验入口提交原件 |

一次切换多项时，使用同一套新镜像并逐项验收。原生服务没有隔离转换套接字时保留 Word 关闭，不影响文字和安全嵌图。同一组织和连接的图文验证结果在重启后继续有效，24 小时后过期。临时错误可在 1 分钟后复检。模型、接收端或凭据改变时按第 4 节重新检查。

### 组织管理后台

1. 在「模型服务 → 连接与配置」核对可用的主模型和接收服务，在「用量配额」核对调用额度。检查项目群是否允许 Echo 回答。项目群的配置决定该群使用的主模型。
2. 项目 Echo 只使用当前主模型。分开检查「主模型图文验证」与「运行与备份」中的正文解析、PPT 渲染和 Word 分页。已授权且验证通过才发图片。没有图文能力时，可保存、下载和按文件名查找图片。扫描页无文字层时应说明未读，不会自动切换模型。
3. 清理旧 Compose 中的 `ECHO_REQUIRE_VLM` 和 `ECHO_REQUIRE_OCR`。四份历史密钥文件不再强制这两项就绪，仍保留聊天和转写的既有要求。不要删除其他业务使用的密钥。迁移 039 将旧列表留在 `echo_legacy_readiness` 供核查，保留聊天、转写及已有独立知识库调用记录的必需项。若旧计量已清理，须在「高级设置 → 生产就绪检查」核对独立知识库实际依赖并显式勾选。仅首次导入环境配置时可用 `ECHO_KB_REQUIRE_VLM`、`ECHO_KB_REQUIRE_OCR`。已托管配置以数据库为准。重启后再次验证。
4. 在源码目录执行 `npm test -- test/model-connections.test.ts test/project-*.test.ts test/documents/`。用例覆盖旧授权迁移、项目读写与交付、阅读计划和部署脚本，使用临时数据与模型替身。新客户端连接旧服务时应保留普通分享，未声明只用主模型时禁止附件分析及可能自动识图的上传。

### 可选能力

**PPTX 整页识别** 需要已验证能看图的主模型及隔离渲染环境。Docker 使用下文的 `slide-renderer`。旧构建参数 `ECHO_SLIDE_RENDER=1` 只能安装本机转换工具，容器内仍可能无法启动 bubblewrap。新方式无需这个参数，也无需调整宿主机权限。禁止使用特权模式、额外授权或放宽 seccomp。

**公开检索** 默认关闭。仅在组织已批准服务后配置 `ECHO_PROJECT_SEARCH_URL`（HTTPS）及所需的 `ECHO_PROJECT_SEARCH_KEY_FILE`。将密钥文件以只读方式挂入容器，变量填写容器内可读路径。检索只发送用户确认过的公开搜索词。

---

## 3　构建并切换服务

### 方式 A　原有 Docker Compose 部署

在原部署目录的同一个 Bash 会话执行。下面的完整命令用于启用隔离渲染的部署。仅升级 API 时，从 `dc` 保留现网 Compose 参数，跳过 `slide-renderer` 的构建、启动和整页渲染验收。沿用原 Compose 项目名、端口和数据卷。如原先用了 `-p`，把相同参数加进数组。主机 Nginx 或内网直连按原部署仅取消对应一行的注释。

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

### 逐项检查

启用整页渲染的服务使用下列命令。仅验收 PPTX 与正文解析时将 `--word` 换为 `--documents`。原生服务使用 `node --env-file=.env deploy/check-slide-render.mjs --documents`。脚本始终要求 PPTX 渲染通过。仅开放正文、未部署渲染的服务可直接在 `/api/v1/health` 核对 `documentPolicy` 和 `documentParse`。命令只读取本机健康状态。

```bash
"${dc[@]}" exec -T echo-server node --input-type=module - --docker --word < deploy/check-slide-render.mjs
```

- `checks.schema` 要求数据库版本至少为 42，`checks.mainOnly` 检查运行中服务声明的接收方策略。`--documents` 额外要求阅读计划启用和 `documentParse` 就绪。`--word` 同时要求 `wordRender` 就绪，最多轮询约 90 秒。Word 测试检查两页文字、分页和位图。后台「运行与备份」允许单独复检。若提示未启用，核对四个依赖开关及运行中的容器环境。
- `word_mismatch` 表示本次输出与清理后的正文或分页不符。核实 Writer 版本、分页符、字体与文件复杂度。保护机制会拒绝该次页图。限定页码时禁止降级成全文。批注、修订、隐藏样式、页眉页脚或其他复杂结构可能阻止整页转换，需逐个查看回执。
- 脚本只检查服务配置、数据库及解析和渲染条件，不要求独立图片或 OCR 服务，也不证明模型能够看图。
- 获准后在「模型服务 → 连接与配置 → 主模型图文验证」核对项目所用模型和接收主机，点击对应验证按钮。每次验证最多调用三次合成样本，成功证据保留 24 小时。未知、失败或已过期时只可重新授权文字范围。

### PPTX 升级必查

第 3 节最后的 `deploy/check-slide-render.mjs` 读取本机正在运行的 API。首次查询可能是 `checking`，脚本会轮询约 45 秒。退出码 0 表示所有 `checks` 均为 true。退出码非 0 时先处理失败项，保留脱敏结果。还要通过原对外地址检查 `/api/v1/health`，确保代理指向同一版本。多个副本要逐个核对。

- 必须看到 `slideRender.status=ready`、`code=ok` 和本次启动后的 `checkedAt`（毫秒）。自检用内置 PPTX 验证转换、页数、转图和像素内容，不读取群文件、不调用模型。容器健康和 `ok=true` 仅代表服务存活。
- 真实视觉识别需另用获准的测试项目验证。没有发送授权时停在服务自检，并注明「真实模型待验」。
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

- `GET /api/v1/health` 应返回 `ok=true`、`schemaVersion=42`、`documentPolicy.mainOnly=true`、`models.productionReady=true`、`models.readinessReasons=[]`、`models.chat.configured=true`。开启阅读计划时同时核对 `documentPolicy.planner=true` 和 `documentParse.status=ready`。Compose 还需 `models.antivirus.available=true`。看不到旧用户、项目或原文件时立即停写并核对卷。
- 用包含本轮改造的桌面构建登录组织，刷新项目能力。请按能力协商结果判断，查看已认证的 `GET /api/v1/projects/capabilities` 响应中的 `data`。

| 字段 | 启用全套功能时的预期 |
| --- | --- |
| `projectEchoAnalysis`、`projectEchoDocuments` | 均为 true，`projectEchoRevision` 为正整数 |
| `documentPlanVersion` | 开启新阅读后为 1。项目群设置的 `documentCapabilities` 包含主模型、主机、能力修订和图数上限。授权消息版本为 2 |
| `projectEchoMainOnly` | 项目能力和设置均为 true。图文直读还需 `documentCapabilities.status=verified` 且 `mainImages>0` |
| `projectDocumentStates`、`projectChatFileList`、`projectChatFilePromotion` | 前两项始终为 true。第三项反映群文件转存开关 |
| `projectTaskChatFiles`、`projectTaskReplyFiles` | 任务附件关闭时省略两项。两项均为 true 时，可从 Echo 的直接回复重新选择原消息文件 |
| `assignmentBatches`、`executionLeases`、`reviewDocuments` | 此版本均为 true，对应任务拆分、设备接手和私密送审 |

### 在测试项目验收

优先执行第 1、2 项。另用两页 Word 分别询问正文与第 2 页排版，确认指定页的仅文字请求可以定位正文且无转图和识图调用，页码指定后不出现其他页专属内容。使用已获授权的模拟材料，选中要分析的附件，提问「@Echo 请按页说明标题、图形位置、图片中的数字和编号」。展开 Echo 回复下的「阅读详情」，核对授权页码、文字范围、图像是否生成、主模型是否确认接收、图文结果是否已核对。仅有嵌图、传输结果不明或缺少回执时，不能报告整页已核对。普通提问会优先渲染含图或图表的页。首次部署全套功能时再检查其余项目。

1. 普通分享截图不触发分析。另发一张有唯一编号和图形的测试截图，提及 @Echo，明确勾选图片并询问编号和形状。核对答案与接收服务。模型配置变化返回 409 时刷新后重新确认。
2. 发送含标题、图片、隐藏页和备注的 PPTX，选中并按页提问。核对文字、图片、可见页码和缺失提示。隐藏页及备注不应出现。每条消息新上传合计最多 5 MiB，每轮最多选 10 项，合计最多识别 12 张图片或渲染页。更多页面可指定范围补读。
3. 换到另一个测试项目，确认无法引用前一项目的截图或记忆。单独授权本人上传的文件给本人负责的团队任务，核对设备和清单。撤回后新领取应失败。历史分享不自动授权，已交付内容无法远程收回。
4. 在「群聊文件」核对已分享的文件。原发送者手动转存后才在「项目文档」出现。同一请求重试只能创建一个副本。撤回原消息后，群文件和其分析详情不再可见，转存文档仍可打开。重启后复查原文档版本、旧群文件、交付记录与权限。
5. 从 Echo 的直接回复交办，显式选择本人原消息中的一份文件。检查任务只包含所选来源，创建任务本身不会启动设备。重复接手不新增第二个会话。送审后其他成员不应看到未发布的正文、草稿名或本机路径。通过验收后仍需单独发布，重复提交同一发布请求不新增文档。
6. 分别检查纯文字、未验证、暂时不可用时的回复。确认仅发送已授权的正文，截图和版式缺口如实展示。复核测试时间段下的项目模型用量，独立识图和 OCR 外发均为零。若发现意外接收方、跨项目内容或重复执行，暂停相应功能并保留脱敏回执。

### 回退及交接

**能力回退** 可设置 `ECHO_PROJECT_CHAT_FILE_PROMOTION=false` 或 `ECHO_PROJECT_TASK_REPLY_FILES=false` 暂停新增转存或回复交办。对文档处理可先关出现问题的 `ECHO_WORD_PAGE_RENDER` 或 `ECHO_DIRECT_DOCUMENT_VISION`，重建 API。必要时再关 `ECHO_DOCUMENT_PLANNER`。客户端刷新并重新确认，旧授权无法表示新限制时停止该次分析。已共享的附件保留原可见范围。若合成文件试验发生远端删除未确认，保留调用记录，停止后续试验并核实远端清理，不能清空账本后重试。

**仅回退本轮补丁**时，若新旧程序支持同一库版本且已验证回退后也只向主模型发送材料，保持原项目名、数据卷和密钥。构建失败且尚未切换时保留原服务。需要撤销切换时，用第 3 节记录的旧镜像标签恢复原服务镜像和原 Compose 参数，恢复升级前的配置，按原方式仅重建 API 并核对健康状态、原项目及附件。确认不再使用新增渲染容器后才停止它。原生部署切回原发布目录和服务配置。不要关闭原已启用的项目功能。

若仅需临时停用独立渲染，可恢复原 Compose 参数去掉本次叠加文件，确认没有残留的 `ECHO_SLIDE_RENDER_SOCKET`，再重建主服务。缺少可用本机渲染环境时仍能解析结构和允许的内嵌图。

若跨数据库版本降级，先停写并另存升级后的数据，禁止恢复自动识图或重放原附件授权。将升级前完整备份恢复到新空目录，配套恢复原代码、配置与密钥。Compose 需切换到含原 `echo.db` 和 `storage/` 的恢复卷。核对并处理备份后的新增数据，禁止让旧程序直连已升级库。

交接时回报实际提交号、部署方式、数据库版本、脚本退出码和脱敏输出、对外健康状态、整页渲染及真实视觉测试结果，列明失败或未测项。不要转发密钥、登录令牌、完整日志或真实群文件。
