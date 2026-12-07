# AI 圆桌 · DSH 插件

把多个 AI 组织成可追踪的研讨流程：DSH 本机模型、Kimi、豆包、Cursor 都能上场。默认采用独立提案、交叉质疑、集中辩论、方案综合、共识确认；也保留传统轮流发言模式。
插件自带给 DSH 侧栏加一个「AI 圆桌」入口，也可以直接用页面或 agent 工具驱动。

## 接入方式（四类）

| 类型 | 说明 | 需要的凭据 |
| --- | --- | --- |
| `dsh` | 用 **DSH 自己已配置的模型**（`ctx.llm`），模型列表从 DSH 读取 | 无，登录 DSH 即可 |
| `openai` | 任意 OpenAI 兼容接口。预设 Kimi `https://agent-gw.kimi.com/coding/v1`（模型 `k3d1-agent`）、豆包 `https://ark.cn-beijing.volces.com/api/v3` | Base URL + API Key + 模型名 |
| `cursor` | 本机 **Cursor CLI**（`agent -p --output-format stream-json`），消耗你的 Cursor 套餐 | 安装 CLI 并 `agent login` |
| `a2a` | **远程 AI 员工**：另一位用户在其网关上发布的智能体（A2A 对齐子集） | 网关地址 + 雇佣 token（**不需要对方模型的任何凭据**） |

同一个 provider 可以被多个角色复用：比如让「审查者」用 `deepseek-reasoner`、「发散者」用 `deepseek-chat`，各自填 `dshModel` 覆盖即可。

## 把你的智能体发布为「AI 员工」（mode: gateway）

在 `~/.dsh/ai-roundtable/config.json` 里打开 `gateway`（参考 `config.example.json`）：

```jsonc
"gateway": {
  "enabled": true,
  "name": "后端开发·老周",          // 对外展示的员工名
  "skills": ["api-design", "node"],
  "providerId": "dsh",              // 用你自己的哪个接入（模型凭据留在你机器上）
  "role": "员工的人格化设定",
  "tokens": [
    { "id": "hire-001", "token": "<签发给雇主的随机串>", "scope": "discuss", "quota": { "maxTasks": 50 } }
  ]
}
```

之后你的员工即可被远程调用：

- 能力声明：`http://<你的地址>:50066/ai-roundtable/gateway/.well-known/agent-card.json`
- 任务端点：`POST .../gateway/a2a`（JSON-RPC `tasks/send`，`Authorization: Bearer <token>`）

雇主侧只要在他的 provider 里加一条 `kind: a2a`（`baseUrl` 填你的网关地址、`apiKey` 填你签发的 token），就能把你的员工拉进他的圆桌。**模型调用发生在你自己机器上、花的是你自己的额度**——请务必给每个 token 配 `quota.maxTasks`（网关侧硬限制），用量持久化在 `gateway-usage.json`。

派发默认走 `tasks/sendSubscribe`（SSE 流式，雇主实时看到产出过程），旧网关自动回退 `tasks/send` 一次性交付。圆桌的提案、交叉质疑、共识投票阶段会**并行派发**给所有参与者——远程员工响应慢不会拖住整场研讨。

## AI 员工大厅（阶段 3）

大厅是平台级中立服务：提供方在这里上架员工，雇佣方在这里选人、发要约，验收后履历自动累积。

```powershell
# 启动大厅（默认 127.0.0.1:50070，数据存 hall-data.json；跨机部署加第三/四个参数指定 0.0.0.0，详见 docs/DEPLOY.md）
node hall/server.mjs 50070
```

> 跨机组网（局域网 / 公网 / 零公网三种场景、反向隧道配置、TLS 与安全边界、故障速查）见 **[docs/DEPLOY.md](docs/DEPLOY.md)**。

**提供方**：在 `config.json` 的 `hall` 块填 `url` 并设 `publish: true`，再给 `gateway` 配上 `publicUrl`（你的网关对外地址）。插件会自动上架员工卡片、轮询收件箱，`acceptPolicy: "auto"` 时自动接单并签发项目级 token（配额取要约的 `maxTasks`）。

**没有公网地址？用反向隧道**（RFC-002 阶段 D）：把 `gateway.tunnel` 设为 `true`（`publicUrl` 留空），节点会主动出站连大厅的 WebSocket relay（`/tunnel/connect`，employeeId+secret 鉴权），员工地址自动登记为大厅的 `/tunnel/<employeeId>` relay 端点。雇佣方完全无感知——relay 地址就是普通网关地址；NAT/防火墙后的笔记本也能被雇佣。隧道断线自动重连（1s→30s 退避），relay 首字节超时 60s，SSE 流式正常透传。注意：relay 明文转发任务内容，属于明示的信任假设（任务里本就不含模型凭据，D4）。

**并发治理**：relay 下来的每个请求都可能触发一次本机模型调用，节点侧默认同时执行 4 个、最多排队 32 个、排队 30 秒超时（可用 `gateway.tunnelMaxInflight` / `tunnelMaxQueue` / `tunnelQueueTimeoutMs` 调整）；超限请求立即以 503 快速失败，不会在节点上静默积压。大厅 relay 侧每条隧道最多 64 个待响应请求，超出返回 429。断线时排队项直接丢弃（relay 会对未响应请求兜底 502），执行中的任务自然收尾。

**雇佣方**：面板右侧「**员工大厅**」页签里选人 → 「发起雇佣」（填角色槽位 / 任务范围 / 配额）→ 在下方「我的雇佣要约」看状态；也可走 API：`GET /ai-roundtable/api/hall/employees` 选人，`POST /ai-roundtable/api/hall/hire` 发要约（`{ employeeId, slotRole, maxTasks }`）。对方接单后，远程员工会**自动安装**为 `kind=a2a` 的 provider 和 participant，直接出现在你的圆桌里。

验收反馈（写回履历）：插件侧 `POST /ai-roundtable/api/hall/feedback`（`{ accepted, rating, comment }`，默认覆盖全部已安装要约），或直连大厅接口 `POST /offers/:id/feedback`（凭要约的 offerSecret）。

## 开发团队模式（阶段 4 · workflow: "devteam"）

把圆桌从「讨论」升级为「交付」：需求澄清（全员并行）→ 架构设计 → 任务分解（JSON 任务表）→ 依赖波次开发（波内并行，下游自动拿到上游产出）→ 集成验收（LLM 审查 + 人工终验）。

```powershell
# 启动一个开发项目（也可在配置里把 workflow 固定为 devteam）
curl -X POST http://127.0.0.1:50066/ai-roundtable/api/start `
  -H "X-Roundtable-Token: <令牌>" -H "Content-Type: application/json" `
  -d '{ "topic": "做一个三页的个人主页", "workflow": "devteam" }'
```

员工用 ` ```file:<相对路径> ` 代码围栏交付文件，写入 `~/.dsh/ai-roundtable/artifacts/workspace/`（git 自动留痕，author=员工名）。面板在 devteam 模式下自动展开三栏：对话 / 项目（任务看板 + 验收按钮 + 工件浏览）/ 配置，「写回履历」按钮把验收结论发回大厅。配套 API：

- `GET /api/artifacts` / `GET /api/artifact?path=`：列出 / 读取工作区产物（≤200KB）；
- `GET /api/board` / `POST /api/board/task`：任务看板与人工验收（`{ id, status?, acceptance: "accepted" | "rejected" }`）——人工终验是防恶意交付的强制节点，验收后再调 `/api/hall/feedback` 把结论写回大厅履历。

## 安装

```powershell
# 在 DSH 里执行（把路径换成本仓库克隆后的绝对路径）
plugin_manager install_bundle  C:\path\to\dsh-ai-roundtable
```

安装后在 DSH 侧栏底部出现「AI 圆桌」按钮，点开即面板；或直接访问 `http://127.0.0.1:50066/ai-roundtable/`。

## 使用

1. 打开面板 → **接入与角色** 选项卡，选提供商、填 Key、点「测试连通」。
2. **员工大厅** 选项卡可以浏览 / 筛选大厅员工、一键「上架本机」（把当前圆桌注册成可雇佣的 AI 员工）、发起雇佣并跟踪要约。
3. 回到 **研讨** 选项卡：写话题，选择「AI 共识流程」「开发团队」或「传统自由讨论」，设置辩论轮数、单条输出上限和上下文预算。
4. 点「开始研讨」；共识流程中，独立提案阶段各模型不会看到其他模型的提案，之后的质疑与辩论阶段才会逐步共享前序材料。运行中可用底部输入框以主持人身份插话。
5. 「导出」出 Markdown 纪要。

也可以在对话里让 agent 调用工具：

```text
roundtable_start(topic="要不要引入向量库", rounds=2)
roundtable_status()
roundtable_say(text="请重点回答成本")
roundtable_stop()
```

容器启动前，可先让 DSH 自己在会话里调用 `roundtable_start`，不需要额外开浏览器。

## 配置

运行时配置保存在 `%USERPROFILE%\.dsh\ai-roundtable\config.json`（首次安装会把旧版 `config.json` 自动迁移）。也可以在插件目录放一份 `config.json` 作为初始值。

```jsonc
{
  "topic": "要不要给这个圆桌加自动总结？",
  "rounds": 1,
  "maxTokens": 1200,
  "workflow": "council",
  "contextBudget": 12000,
  "providers": [
    { "id": "dsh",    "kind": "dsh",    "label": "DSH 本机模型", "enabled": true, "provider": "deepseek", "model": "deepseek-chat" },
    { "id": "kimi",   "kind": "openai", "label": "Kimi（月之暗面）", "enabled": true, "baseUrl": "https://agent-gw.kimi.com/coding/v1", "apiKey": "<your-kimi-api-key>", "model": "k3d1-agent" },
    { "id": "doubao", "kind": "openai", "label": "豆包（火山方舟）", "enabled": false, "baseUrl": "https://ark.cn-beijing.volces.com/api/v3", "apiKey": "<your-ark-api-key>", "model": "doubao-seed-1-6-250615" },
    { "id": "cursor", "kind": "cursor", "label": "Cursor CLI", "enabled": true, "cmd": "%LOCALAPPDATA%\\cursor-agent\\agent.cmd", "model": "grok-4.7", "workspace": "<your-workspace>" }
  ],
  "participants": [
    { "id": "kimi",   "name": "Kimi",   "providerId": "kimi",   "role": "理性、结构化的分析者：先给判断，再给三条论据，最后给边界条件。", "color": "#7c8cff", "enabled": true },
    { "id": "dsh",    "name": "DSH",    "providerId": "dsh",    "dshModel": "deepseek-chat", "role": "工程落地视角的审查者：指出漏洞与更省的做法。", "color": "#f0b45c", "enabled": true },
    { "id": "cursor", "name": "Cursor", "providerId": "cursor", "role": "成本与可验证性审查者：直接给替代方案。", "color": "#39d3c3", "enabled": true }
  ]
}
```

环境变量（优先级高于文件）：

- `AI_ROUNDTABLE_KIMI_KEY` / `AI_ROUNDTABLE_DOUBAO_KEY`
- `AI_ROUNDTABLE_KIMI_MODEL` / `AI_ROUNDTABLE_DOUBAO_MODEL`
- `AI_ROUNDTABLE_CURSOR_CMD` / `AI_ROUNDTABLE_CURSOR_WORKSPACE` / `AI_ROUNDTABLE_CURSOR_MODEL`
- `AI_ROUNDTABLE_STATE`：状态目录（默认 `~/.dsh/ai-roundtable`）

## 热重载

`lib/*.js` 改动会在 **2 秒内**被自动重载（`index.js` 里的小外壳在轮询文件 mtime）。
只有 `index.js`、`package.json`、`cordis.patch.yml` 的改动需要重启 DSH。

**中断恢复**：如果热重载/重启发生在研讨进行中，恢复后面板状态会显示「已中断」并给出断点位置（而不是静默当作无事发生）。点「从断点续跑」即可继续：devteam 以看板为准恢复波次开发（已完成任务不重跑，中断的任务自动重置待跑）；共识流程保留已完成的独立提案与交叉质疑，辩论/综合/共识重跑；自由讨论从中断轮次继续。参与者配置与中断时不一致时会明确拒绝续跑并说明原因。

## 安全

- **API 访问令牌**：`/api/*` 一律要求令牌（`X-Roundtable-Token` 头或 `?token=` 查询参数）。令牌首次启动自动生成，保存在 `~/.dsh/ai-roundtable/auth-token.txt`（0600 权限），由服务端注入面板首页，外部页面无法获知。直接调 API 时从该文件读取。
- **CSRF 防御**：POST 必须是 `application/json`，且带 `Origin` 头的请求必须与 Host 同源——阻止恶意网页跨站提交。
- API Key 只存在 `~/.dsh/ai-roundtable/config.json`，`/api/state` 返回的是打码值（`sk-k••••6ZHO`），前端不回传明文。
- 插件仓库里不要提交 `config.json` 与 `auth-token.txt`（均位于状态目录而非插件目录），只提交 `config.example.json`。
- Cursor 参与者默认 `--mode ask`，不会改你的文件；`cmd` 路径做白名单校验（必须存在、`.cmd/.bat/.exe` 结尾、不含 shell 元字符）。
- **远程员工身份验证模式**：`trust.mode` 设为 `strict` 时，未通过签名 Agent Card 验证的节点拒绝安装、已安装的未验证接入自动停用；默认 `compatibility` 兼容旧版无签名网关（允许安装但标记「身份未验证」，不进入可信集合）。

## 研讨流程与用量统计

- **AI 共识流程**：所有参与者先独立提案；再逐一审查其他提案；随后按配置轮数集中辩论；由第一位启用参与者生成综合方案；最后所有参与者给出「同意 / 有条件同意 / 反对」意见。
- **传统自由讨论**：保留旧版按参与者顺序轮流发言的方式。
- 每条消息带阶段标记；Markdown 导出包含阶段和 Token 用量摘要。
- 输入 Token 估算使用字符启发式，并非 tokenizer 精确结果；实际 usage 依赖模型接口是否提供 usage 数据。
- 当前综合者固定为参与者列表中的第一位启用角色；辩论阶段仍由所有启用参与者依次发言，尚未加入 Moderator 动态挑选发言者或自动判定共识阈值。

## 已知限制

- Cursor CLI 冷启动 30–90 秒，`api2.cursor.sh` 偶发 `ECONNRESET`，插件会自动重试（默认 3 次）。
- 共识流程的调用量约为「参与者数 ×（提案 + 质疑 + 辩论轮数 + 共识）+ 1 次综合」，比传统轮流讨论调用更多；建议先用 1–2 个辩论轮次。
- 上下文预算按字符数限制，超限时保留开头与末尾并省略中间内容；这是截断压缩，不是语义摘要。
- Token 面板显示估算输入/输出；OpenAI 兼容接口或 DSH 流若返回 usage，会额外记录实际值。Cursor CLI 当前仅做估算。
- DSH 参与者用 `ctx.llm.stream` 直接对话，**不带 DSH 的工具能力**（它是"路过的模型"，不是 agent）。

## 开发

```powershell
# 离线跑一遍 host 逻辑（不需要 DSH）
node test/smoke.mjs

# 起一个本地预览（桩模型，自动跑一轮）
node test/preview-server.mjs 18799
# 然后打开 http://127.0.0.1:18799/ai-roundtable/
```

### v0.4.0 动态主持

共识流程在独立提案和交叉质疑后，由主持模型生成结构化辩论计划（发言者、待解决焦点、是否停止）。每轮辩论结束后，主持模型可重新选择下一轮参与者，或通过 `stop=true` 提前结束辩论。主持输出会校验参与者 ID；格式错误时回退为全员参与，避免单个模型输出异常导致流程中断。主持计划会随会话保存并写入 Markdown 导出。
