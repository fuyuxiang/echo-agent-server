# 检索评估

`npm run eval` 以 `eval/dataset.jsonl` 为输入，以测试账号登录后调用 `POST /api/v1/retrieve`。每题最多请求 8 个片段，多跳题发送 `multi_hop=true`。评估覆盖检索证据和访问权限，生成式问答 `/api/v1/knowledge/ask` 有独立的后端测试。

## 本地运行

在仓库根目录使用 Node.js 22 执行以下命令。`eval:ci` 构建服务、启动临时数据库和存储、写入组织及团队样本文档，再运行评估。默认测试端口为 8789，可用 `ECHO_EVAL_PORT` 修改。退出时停止测试服务。

```bash
npm ci
ECHO_JWT_SECRET="$(openssl rand -hex 32)" \
ECHO_MASTER_KEY="$(openssl rand -hex 32)" \
ECHO_ADMIN_USER=admin \
ECHO_ADMIN_PASSWORD=eval-local-password \
ECHO_RATE_LIMIT_RETRIEVE=0 \
npm run eval:ci
```

也可用 `ECHO_EVAL_BASE_URL` 指定已启动并准备样本的测试服务，再运行 `npm run eval`。默认地址为 `http://127.0.0.1:8787`。评估会创建缺失的测试账号，并可能重置同名测试账号的密码。使用专用测试库。可通过 `ECHO_EVAL_USERS` 提供凭据，例如 `u_member_1:um1-password,u_member_2:um2-password`。

控制台打印汇总，明细写入 `eval/reports/<UTC 开始时间>.json`。阈值检查失败返回非零退出码，GitHub Actions 会上传报告。

## 数据集

每行一个 JSON 对象。以下是一条事实题。

```json
{
  "id": "q001",
  "kind": "fact",
  "question": "差旅住宿标准是多少",
  "expected_doc_ids": ["d_travel_v3"],
  "expected_answer_points": ["一线城市500", "其他城市350"],
  "as_user": "u_member_1",
  "must_not_leak": ["d_board_secret"]
}
```

`expected_doc_ids` 用于判定召回与相关片段，`expected_answer_points` 是证据应支持的要点，`as_user` 指定访问身份，可选的 `must_not_leak` 列出禁止召回的文档 ID。

| 类型 | 条数 | 用途 |
| --- | ---: | --- |
| `fact` | 60 | 事实证据召回 |
| `multi_hop` | 30 | 多跳检索 |
| `exact_term` | 30 | 型号、缩写、工号等精确词 |
| `no_answer` | 15 | 无匹配材料 |
| `permission` | 15 | 按访问身份阻止召回受限文档 |

## 指标与门禁

| 指标 | 阈值 | 口径 |
| --- | --- | --- |
| 召回率 | ≥ 0.85 | 至少召回一个期望文档即命中，排除 `no_answer`。期望文档为空的权限题以片段为空为命中。 |
| 精确率 | ≥ 0.70 | 相关片段数除以实际返回片段数，再按同一组题目取平均。期望文档为空的权限题以片段为空计满分。 |
| 忠实度 | ≥ 0.80 | 无评审模型时，检查归一化的期望要点是否都出现在召回片段与记忆中。 |
| 相关性 | ≥ 0.85 | 无评审模型时，按期望文档命中计分。无答案或无期望文档的题以片段为空计分。 |
| 无答案正确率 | ≥ 0.90 | `no_answer` 题的 `chunks` 与 `memories` 均为空。 |
| 权限泄漏 | 0 | 任一 `must_not_leak` 文档出现在返回的片段中即触发门禁。 |
| 检索延迟 p95 | ≤ 800 ms | 对成功返回的 HTTP 检索请求计时。 |

配置 `ECHO_EVAL_JUDGE_URL` 和 `ECHO_EVAL_JUDGE_MODEL` 可启用证据评审，`ECHO_EVAL_JUDGE_KEY` 可选。评审失败时保留本地近似分数。评审使用测试问题、期望要点、期望文档 ID、召回证据和文档标题。
