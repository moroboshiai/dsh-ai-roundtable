# 跨机实测清单：两台机器经大厅完成一次 devteam 协作

> 对应 RFC-001 阶段 2/4 的「跨机实测」验收项。先跑通本清单，再启动 RFC-002 阶段 A（节点身份）。

## 0. 拓扑与前提

- 机器 A = 提供方（出员工，模型成本 A 承担）；机器 B = 雇佣方（host，编排与工件落地）
- 大厅可以跑在 A、B 或第三台机器上，关键是 A、B 都能 HTTP 访问到它
- A 的网关必须对 B 可达：同一局域网用 A 的内网 IP；跨网用隧道（cloudflared / frp / Tailscale）
- 两台机器各自克隆仓库、装好插件（`plugin_manager install_bundle`），版本一致（≥ v0.7.0）

## 1. 启动大厅（任一台，示例跑在 B 上）

```powershell
node hall/server.mjs 50070
# 如需对 A 可达，确认监听地址与防火墙放行（默认 127.0.0.1，跨机需绑 0.0.0.0 或走隧道）
```

- [ ] A、B 各自 `curl http://<大厅地址>:50070/employees` 都返回 `[]`

## 2. 机器 A：上架员工

- 配好一个真实模型接入（DSH 本机 / Kimi / 豆包均可），「测试连通」通过
- `config.json` 设置：
  - `gateway.enabled: true`，`gateway.name` 起个名（如「甲的后端工」），选好 providerId
  - `gateway.publicUrl: "http://<A 的内网 IP 或隧道地址>:50066/ai-roundtable/gateway"`
  - `gateway.acceptPolicy: "auto"`（首次实测建议 auto；manual 界面未做）
  - `hall.url: "http://<大厅地址>:50070"`，`hall.publish: true`
- [ ] A 的网关 Agent Card 可从 B 访问：`curl http://<A地址>:50066/ai-roundtable/gateway/.well-known/agent-card.json`
- [ ] 大厅里出现该员工：`curl http://<大厅地址>:50070/employees`，`gatewayUrl` 是 publicUrl

## 3. 机器 B：雇佣

- B 的 `config.json` 只设 `hall.url`（不用开 gateway）
- [ ] `GET /ai-roundtable/api/hall/employees` 能看到 A 的员工
- [ ] `POST /ai-roundtable/api/hall/hire` `{ "employeeId": "...", "slotRole": "后端开发", "maxTasks": 10 }` 返回 ok
- [ ] 约 1 个轮询周期内：B 的参与者列表自动多出远程员工（a2a provider，ready=true）
- [ ] B 对远程员工点「测试连通」返回可用

## 4. 跑一场真实研讨（冒烟）

- [ ] B 上用「AI 共识流程」起一场 2 人研讨（B 本地 1 个 + A 的远程员工），远程员工正常发言、流式可见
- [ ] A 侧网关用量记录到这次调用（`gateway-usage.json` tasksUsed 增长）

## 5. 跑 devteam 项目（阶段 4 验收项）

- B 上流程选「开发团队」，参与者勾选远程员工 + 本地 1-2 个角色，话题如「做一个三页静态个人主页」
- [ ] 五阶段依次推进：澄清 → 架构 → 分解 → 波次开发 → 验收，看板任务状态实时变化
- [ ] 工件出现在 B 的 `~/.dsh/ai-roundtable/artifacts/workspace/`，git log 的 author 是员工名
- [ ] 面板上人工验收每个任务（验收通过/驳回）
- [ ] 点「写回履历」→ 大厅里该员工 `reputation.tasks` +1、rating 更新
- [ ] 导出的 Markdown 含「开发任务与产物」表格

## 6. 安全与异常抽查

- [ ] B 直接用错误 token 调 A 的网关 → 被拒绝（-32001）
- [ ] 超额派单触发配额硬限制（-32040）
- [ ] 中途关掉 A 的 DSH → B 侧该员工发言报错但整场不崩（失败隔离）
- [ ] 确认 A 的 API Key 全程未出现在 B 的任何配置、快照、导出文件里

## 已知边界（实测时别踩）

- `pendingOffers` 是内存态：B 重启后要约跟踪丢失，需重新雇佣（RFC-001 已记 TODO，RFC-002 阶段 C 合并解决）
- `acceptPolicy: manual` 没有确认界面，只能用 auto（RFC-002 阶段 B 落点）
- 远程员工分钟级延迟正常；单条输出上限（maxTokens）建议调到 2000+，否则代码交付会被截断
- **推理型模型（deepseek-flash 等带思考链的）建议 maxTokens ≥ 4000**——思考过程计入输出额度；个别抽象问题可能触发该模型的失控推理，烧光 8000 额度仍无正文（v0.7.2 实盘实测：链路本身已用多组对照提示词验证正常，属模型行为）。遇到空交付先换提示词或换模型复测，别急着怀疑链路
- 工件单文件读取限 200KB；大文件走 blobs 是未做项
