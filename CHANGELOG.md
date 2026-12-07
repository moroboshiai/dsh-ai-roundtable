# Changelog

## 1.0.0（RFC-002 阶段 D：反向隧道——NAT 节点一等公民）

- **大厅 WebSocket relay（`hall/server.mjs` + 新 `hall/ws.mjs`）**：零依赖 RFC 6455 服务端子集（握手 / mask 解码 / 分片与 TCP 分段重组 / ping-pong 心跳 25s、75s 无 pong 踢线）。节点用 `employeeId + secret` 在 `/tunnel/connect` 建立 WS；大厅把 `/tunnel/<employeeId>/*` 的 HTTP 请求封装成 WS 消息推给节点，响应（含 SSE 流式增量）分块回传，单连接多路复用（请求 id 关联），首字节超时 60s，隧道断开时挂起请求立即 502，未连接时 503。
- **节点侧隧道客户端（`lib/tunnel-client.js`）**：纯出站连接（Node 自带 WebSocket），指数退避自动重连（1s→30s）；收到请求后**直接调用本地网关路由处理器**（不开任何监听端口），响应流式回传。
- **地址透明切换（`gateway.tunnel: true`）**：上架与接单回执的 `gatewayUrl` 自动用大厅 relay 地址，`publicUrl` 可留空；雇佣方侧零改动——relay 地址就是普通 baseUrl，签名卡验证（TOFU）经隧道照常工作。
- 大厅页签显示隧道状态（已连接/连接中）与生效网关地址；`/health` 带隧道计数。
- 冒烟测试新增 10 项断言（累计 113 项）：relay 地址上架、隧道建立、未连接 503、雇佣全链路（验签经隧道）、SSE 流式经隧道交付、断线自动重连后雇佣方无感知续用。
- 信任假设不变（RFC-002 D10）：relay 明文转发任务内容；任务不含模型凭据（D4），e2e 加密留扩展。

## 0.9.0（RFC-002 阶段 B + C：权限对象 / 人工接单 / Trust Cache）

- **任务包权限对象（B1）**：`tasks/send` 支持 `params.permissions`（`allowedActions` / `dataScope`）；`allowedActions` 超出雇佣 token 的 scope 时网关硬拒绝（-32003），未知 `dataScope` 同样拒绝；通过的任务把 permissions 写入 metadata 审计。缺省不带 permissions 的旧客户端行为完全不变。
- **人工接单（B2）**：新路由 `GET /api/hall/inbox`（待我接单的要约收件箱）与 `POST /api/hall/respond`（人工接单/拒绝，接单走与 auto 相同的 token 签发路径）；大厅页签新增「收件箱（待我接单）」区，`acceptPolicy: manual` 时插件不越权自动接单。
- **Trust Cache（C1）**：`pendingOffers` 持久化到 `trust-cache.json`（0600，含 offerSecret），雇佣要约发出与状态变更时落盘；引擎重启后自动恢复，已安装协作无需重新雇佣。
- **反馈补写队列（C2）**：大厅不可达时验收反馈暂存（返回 `queued: true`），轮询检测到恢复后自动补写；409「已写过」安全清除，不会重复计分。
- **签名卡地址热更新（C3）**：大厅登记的 gatewayUrl 变更时，重新拉取签名卡、验签且 nodeId 一致才热更新 provider 地址（60s 节流），防地址劫持。
- **大厅持久化加固**：`hall/server.mjs` 原子写在 Windows 上遇杀软/索引器短暂占用（EPERM）时自动重试。
- 冒烟测试新增 15 项断言（累计 103 项）：权限对象越权/放行/兼容、manual 全流程（收件箱 → 接单 → token 派任务）、反馈排队补写、Trust Cache 重启恢复。

## 0.8.0（RFC-002 阶段 A：节点公钥身份）

- **节点身份（`lib/node-identity.js`）**：首次启动生成 Ed25519 密钥对（`node-key.json`，0600），`nodeId = nd_ + sha256(公钥)[:24]`；身份与网络地址解绑。
- **签名 Agent Card**：网关卡片携带 `nodeId / publicKey / issuedAt / signature`（canonical JSON + ed25519）；身份初始化失败时降级为无签名卡，不阻断启动。
- **雇佣方 TOFU 验证**：安装远程员工前拉取并校验签名卡——篡改任意字段、nodeId 与公钥不匹配、冒充他人 nodeId 一律**拒绝安装并向面板告警**；首次验证通过登记 `known-nodes.json`，此后同 nodeId 公钥变更拒绝（防中间人）；旧版无签名网关降级为「身份未验证」警告（兼容）。
- **大厅透传身份**：员工卡片携带 `nodeId / publicKey`；大厅页签员工卡显示签名节点徽章。
- 冒烟测试新增 11 项断言（累计 88 项）：身份持久化、签名/篡改/冒用校验、TOFU 登记与公钥变更拒绝、安装验证标记、大厅身份透传。

## 0.7.2（P0.2 修复包 + 本机实盘验证）

- **主理人可指定**：角色新增 `lead: true`（面板角色卡「☆ 设为主理」开关，唯一）。主持人/方案综合（council）与架构师/任务分解/集成验收（devteam）不再固定第一位参与者，由主理人担任；缺省维持原行为。
- **devteam 轮次计数**：验收等阶段的 round 按实际波次递增（澄清1 → 架构2 → 分解3 → 开发4… → 验收 N+1），移除硬编码魔法数字。
- **网关 SSE 断连即中止**：`tasks/sendSubscribe` 客户端断开后立即 abort 模型调用（此前模型空跑到结束，提供方白烧 token）。
- **Cursor CLI 跨平台**：POSIX（macOS/Linux）直接 spawn 无扩展名脚本（数组传参，无 shell 注入面），Windows 维持 cmd.exe /c；停止信号/网关断连会杀掉子进程；默认 cmd 按平台区分（POSIX 默认 `%HOME%/.local/bin/agent`）。
- **本机实盘验证通过**（真实 DSH + 大厅 + deepseek-flash）：Agent Card 拉取 → 大厅要约 → auto 接单（约 3s）→ token 回执 → tasks/send 真实交付（usage/quota 计数正确）→ SSE 流式增量 → 超额任务被 -32040 硬拒绝。
- 实盘发现：推理型模型（如 deepseek-flash）对个别抽象问题会陷入失控推理，烧光 8000 输出额度仍无正文；对照提示词验证链路正常，属模型行为——部署员工时按模型类型上调输出上限（建议 ≥4000），遇到空交付先换提示词复测。
- 冒烟测试 77 项断言全绿（新增 lead 主理人与验收轮次断言）。

## 0.7.1（大厅进界面）

- **新增「员工大厅」页签**：圆桌面板右侧多一个 tab，可直接查看大厅员工（名称/简介/技能徽章/模型/信誉）、按技能筛选、向员工发起雇佣（角色槽位 / 任务范围 / 配额），并跟踪自己发出的雇佣要约状态；右上角「上架本机」一键把当前圆桌注册成大厅员工（自动写 `gateway.enabled` / `hall.publish` / `publicUrl`）。
- **快照下发大厅摘要**：`/api/state` 新增只读 `hall` 字段（`url / publish / employeeId / gatewayEnabled / gatewayName / publicUrl / acceptPolicy / skills / tokens` 计数），**不含 secret 与 token 明文**，供前端显示上架状态。
- **修复侧栏页签事件冲突**：侧栏 tab 选择器从 `.tab` 收窄为 `[data-tab]`，此前点击项目栏的「任务看板 / 工件」（`.tab[data-ptab]`）会串联触发侧栏切换、把「研讨 / 接入与角色」一起隐藏。
- 冒烟测试保持全绿（75 项），激活自检通过。

## 0.7.0（RFC-001 阶段 4：工件层 + devteam 项目制开发流程）

- **`workflow: 'devteam'`**：需求澄清（全员并行）→ 架构设计 → 任务分解（架构师输出 JSON 任务表，解析失败回退单任务）→ **依赖波次开发**（deps 拓扑分波、波内并行派发，下游任务上下文自动携带上游产出文件内容）→ 集成验收（LLM 审查 + 人工终验）。
- **ArtifactStore**：产出经 ` ```file:<相对路径> ` 代码围栏写入 `state/artifacts/workspace/`，路径白名单消毒（禁 `..`/`.git`），每次写入 git commit 留痕（author=员工，git 不可用时退化纯文件）；任务看板 `board.json` 原子落盘并随快照下发。
- **新 API**：`GET /api/artifacts`、`GET /api/artifact?path=`（≤200KB 截断）、`GET /api/board`、`POST /api/board/task`（任务状态 + accepted/rejected 人工验收）、`POST /api/hall/feedback`（验收结论写回大厅员工履历，补全信誉闭环）。
- Markdown 导出新增「开发任务与产物」表格（任务/负责/状态/验收/产物文件）。
- **前端三栏 UI**：devteam 模式下面板自动变为「对话 / 项目 / 配置」三栏——项目栏含任务看板（状态实时刷新、验收通过/驳回按钮）与工件页（工作区文件列表 + 内容查看器）；「写回履历」按钮一键把验收结论发回大厅。
- 冒烟测试新增 15 项断言（累计 75 项）：devteam 全流程（7 条阶段发言、依赖波次顺序、工件写入/列出/读取、路径穿越拒绝、人工验收、反馈写回履历）。

## 0.6.0（RFC-001 阶段 3：AI 员工大厅）

- **Hall Service（`hall/server.mjs`）**：零依赖单文件大厅服务，JSON 原子落盘。
  - 员工目录：上架/更新（写保护 secret）、按技能/可用状态检索、公开视图不泄漏 secret；
  - 雇佣握手中转：要约（offerSecret 读保护）→ 提供方收件箱 → 接单/拒绝 → 回执（雇佣 token 由提供方签发，大厅只存证）；
  - 履历信誉：验收反馈写回 `tasks / acceptRate / rating`。
- **HallClient（`lib/hall-client.js`）**：插件与大厅的交互层，热重载安全的版本化加载。
- **提供方集成**：`hall.publish=true` 时自动上架/维护员工卡片（60s 节流），轮询收件箱，`acceptPolicy=auto` 时自动接单——签发项目级 token（配额取要约 `maxTasks`）并回执。
- **雇佣方集成**：新增 `GET /api/hall/employees`（选人）、`POST /api/hall/hire`（发要约）、`GET /api/hall/offers`（跟踪）；要约被接单后**自动安装远程员工**为 `kind=a2a` provider + participant，即刻可进圆桌。
- 配置新增 `hall` 块与 `gateway.publicUrl` / `gateway.employeeId`；`/api/config` 支持 hall/gateway 键（tokens 不经 API）。
- 冒烟测试新增 11 项断言，覆盖大厅 CRUD/握手/信誉与「上架 → 雇佣 → 自动接单 → 自动安装」双角色闭环。

## 0.5.0（RFC-001 阶段 2：跨用户雇佣最小链路）

- **mode: gateway（提供方网关）**：`gateway.enabled=true` 时，本插件把指定本地接入包装成一个对外可雇佣的「AI 员工」：
  - `GET /ai-roundtable/gateway/.well-known/agent-card.json`：能力声明（A2A Agent Card 对齐子集）；
  - `POST /ai-roundtable/gateway/a2a`：JSON-RPC 2.0 `tasks/send`，Bearer 雇佣 token 认证；
  - **配额硬限制**（per-token `maxTasks`，持久化于 `gateway-usage.json`）：模型成本由提供方承担，网关可独立拒绝超额任务；
  - 员工的模型用发布者自己的配置与凭据执行，调用方永远接触不到（D4 凭据不出域）。
- **kind=a2a（雇佣方适配器）**：新增 `lib/provider-a2a.js`，配置只需「网关地址 + 雇佣 token」；Agent Card 发现、任务派发、usage 回收、10 分钟默认超时。自动注册，参与者可像本地模型一样加入圆桌。
- **流式派发（tasks/sendSubscribe）**：网关新增 SSE 通道，雇佣方可实时看到远程员工的产出增量与思考过程；客户端遇到只支持 `tasks/send` 的旧网关自动回退一次性交付。
- **Orchestrator 派发-回收**：提案、交叉质疑、共识投票三个互相独立的阶段改为并行派发（`parallelTurns`），单个参与者（尤其分钟级延迟的远程员工）失败/卡顿不再阻塞整场；stageResults 仍按参与者顺序回收，辩论阶段保持串行语义。
- 原子写临时文件加随机后缀，支撑并行发言时的并发落盘。
- 冒烟测试新增 9 项断言，覆盖 Agent Card 暴露、非法 token 拒绝、任务交付、配额计数与硬限制、真实 HTTP 全链路、流式增量与回退路径。

## 0.4.1（安全加固）

- **API 访问令牌**：`/api/*` 一律要求 `X-Roundtable-Token` 头或 `?token=` 查询参数（后者供 EventSource 使用）。令牌首次启动自动生成，存于状态目录 `auth-token.txt`（0600），由服务端注入首页，不进仓库与快照。修复「任意网页可跨站表单 POST 改配置 → 替换 cursor.cmd → 命令执行」的攻击链。
- **CSRF 纵深防御**：POST 必须 `Content-Type: application/json`；带 `Origin` 头的请求必须与 Host 同源。
- **Cursor cmd 白名单校验**：路径必须存在、以 `.cmd/.bat/.exe` 结尾、不含 shell 元字符（`& | < > ^ "`）；workspace 同样校验元字符。
- **修复 `start()` 竞态**：`busy` 占位提前到所有 await 之前，并发 start 不再双跑。
- **原子落盘**：`config.json` / `session.json` 先写临时文件再 rename，进程崩溃不再留下截断文件。
- **DSH / OpenAI 调用超时**：默认 5 分钟（provider `timeoutMs` 可覆盖），远端流挂起不再永久卡住整场研讨。
- **Cursor 流式增量去重**：`--stream-partial-output` 的 assistant 事件是累积快照，只向前端广播差量，修复面板成段重复。
- **杂项**：重试正则去重并支持中文「超时」；DSH 就绪检查前移（需已选定 provider/model）；删除死代码导出。
- **Provider 注册表化**：`callDsh/callOpenAI/callCursor` 抽为 `lib/provider-{dsh,openai,cursor}.js` 适配器，按文件名自动发现注册（`provider-<kind>.js` 放入 lib/ 即生效，版本化动态 import 保持热重载有效）。新增接入方不再需要改引擎本体——这是 RFC-001 阶段 1 的最后一块。
- 冒烟测试新增令牌生成、401、415 断言。

## 0.3.0

- 新增 AI 共识流程：独立提案、交叉质疑、集中辩论、方案综合、共识确认。
- 保留传统自由讨论模式，可在面板中切换。
- 提示词按阶段组装；提案阶段不向参与者暴露其他人的提案。
- 增加上下文字符预算，超限时保留开头和末尾内容。
- 增加 Token 用量统计：估算输入/输出、接口实际输入/输出、按模型聚合。
- 消息和 Markdown 导出增加阶段标记与模型用量明细。
- 扩展冒烟测试，覆盖共识流程、传统模式、Token 统计和客户端注册契约。

## Known limitations

- 综合者固定为第一位启用的参与者。
- 主持模型默认使用第一位启用的参与者；尚未提供独立的主持模型选择器。
- 共识阶段收集参与者立场，但不自动计算加权共识阈值；仍需人工审阅反对意见。
- Token 估算采用字符启发式；实际 usage 取决于 provider 是否返回用量字段。

## 0.4.0

- 新增动态主持人：根据提案与质疑生成结构化辩论计划，选择需要回应的参与者与焦点。
- 多轮辩论之间由主持人重新评估分歧，可提前终止已收敛的讨论。
- 主持决策结构化保存并随会话恢复；主持输出异常时安全回退为全员参与。
- Markdown 导出增加主持人调度记录。
- 前端增加主持阶段标识。
