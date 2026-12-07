# RFC-002：联邦式 Agent 网络（Federated Agent Network）—— RFC-001 的增量补丁

- 状态：草案（Draft）
- 前置：RFC-001（双边平台：AI 员工大厅 + 雇佣协议，v0.4.1–v0.7.0 已落地阶段 1–4）
- 范围纪律：**本 RFC 只定义四个增量**——节点公钥身份、反向隧道、任务包权限对象、大厅失效直连缓存。不重开已决事项（A2A 对齐、凭据不出域、大厅最小化、信誉先于结算）。

## 0. 定位：与 RFC-001 的关系

RFC-001 解决了「**双边平台**」：提供方上架员工、雇佣方组队开发，大厅是唯一平台级共享服务。运行一年后（或用户量增长后）必然面对的问题是：

1. 提供方的 token 只是共享密钥，**没有密码学身份**——伪造 Agent Card、截获 token 冒领任务都无法被发现；
2. gateway 要求公网可达，**个人节点（家用电脑 / NAS / 笔记本）进不来**；
3. 任务派发是自由文本 prompt，**权限边界（能做什么、能看什么）没有结构化**，全靠提供方自觉；
4. 雇佣握手强依赖大厅，**大厅宕机 = 新协作全部停摆**，已建立的雇佣关系也无法续期。

RFC-002 不引入新平台角色，只给 RFC-001 的既有实体（gateway、offer、token、employee card）增加身份与韧性。**大厅仍然不做执行、不碰凭据；四件套全部落地后，大厅可以从「必需」降级为「可选的便利设施」。**

明确排除（避免过度设计）：OAuth 2.0 / mTLS 全套、多 Directory 同步、跨组织治理与审计框架、结算系统（仍属 RFC-001 阶段 5 预留）。

## 1. 术语与实体

| 实体 | 定义 | 对应 RFC-001 |
| --- | --- | --- |
| Node（节点） | 一个自治边界：一组 provider + gateway + 本地存储 | 提供方/雇佣方的插件实例 |
| Node Identity | 节点长期身份：Ed25519 密钥对，Node ID = 公钥指纹 | 无（新增） |
| Agent Card | 能力名片，**经节点私钥签名** | gateway 的 agent-card.json（升级为签名版） |
| Task Packet | 结构化任务包，含权限对象 | tasks/send 的 params（扩展） |
| Trust Cache | 对已知节点的本地信任缓存（Agent Card + 公钥 + 雇佣 token） | 无（新增） |
| Reverse Tunnel | 节点主动出站建立的任务接收通道 | 无（新增；gateway 的第二种形态） |

不变量：**Node ID 与网络地址解绑**。节点可以换机器、换 IP、换隧道出口，只要私钥不变，身份与信誉连续。地址永远通过签名的 Agent Card 更新。

## 2. 增量一：节点公钥身份

### 2.1 密钥与标识

- 首次启动 gateway 或 hall.publish 时生成 Ed25519 密钥对，私钥存状态目录 `node-key.json`（0600，不进快照、不进导出）；
- `nodeId = "nd_" + sha256(publicKey)[:24]`（hex 编码，实现见 `lib/node-identity.js`）；
- 公钥随 Agent Card 发布，**Card 整体带签名**：

```jsonc
{
  "name": "甲的后端工",
  "nodeId": "nd_7f3k…",
  "publicKey": "<base64>",
  "endpoints": { "rpc": "/ai-roundtable/gateway/a2a" },
  "issuedAt": 1733500000,
  "signature": "<ed25519(card 除 signature 外的 canonical JSON)>"
}
```

### 2.2 验证与吊销

- 雇佣方首次拿到 Card 时记录 `nodeId → publicKey`（TOFU，信任首次使用），此后地址变更只接受**同一私钥签名**的新 Card；
- 签名不匹配 → 拒绝安装并在 UI 显著告警（可能是中间人，也可能是提供方丢了私钥——人工确认后重置）；
- 吊销：提供方删除密钥即自然失效；大厅侧删除员工卡片即下架。不做 CRL/OCSP 式基础设施。

### 2.3 与 token 的关系

雇佣 token 不变（仍然是 bearer + 配额硬限制）。公钥身份解决的是「**这个端点是谁**」，token 解决的是「**这次调用被不被允许**」。两者正交，后者已在 v0.5.0 落地。

## 3. 增量二：反向隧道（Reverse Tunnel）

### 3.1 问题

RFC-001 的 gateway 是被动 HTTP 服务，要求提供方有公网地址（`gateway.publicUrl`）。个人节点多数没有。

### 3.2 设计

- 节点向大厅（或任意 relay）发起 **WebSocket 出站长连**，注册 `nodeId`（签名质询-应答认证：relay 发随机数，节点用私钥签名）；
- 雇佣方 `tasks/send` 的 HTTP 请求到达 relay，relay 按 nodeId 转发进隧道，节点本地执行后经隧道回传；
- SSE 流式（`tasks/sendSubscribe`）在同一条隧道上多路复用（每个任务一个 stream id）；
- Agent Card 的 endpoint 写 relay 分配的地址（如 `wss://hall.example/tunnel/nd_7f3k…`），对雇佣方透明——**雇佣方代码零改动**。

### 3.3 边界

- relay 只做转发，**不解密、不缓存任务内容**的理想形态需要端到端加密，本版不做——理由：relay 通常就是大厅运营方，且任务内容本身不含凭据（D4 已保证）。列为已知信任假设，写进文档；
- 断线重连指数退避（1s → 60s 封顶）；隧道断 = 员工离线，大厅可用状态同步置灰；
- 直连（公网 gateway）与隧道两种形态并存，Agent Card 里是什么地址就用什么，雇佣方无感。

## 4. 增量三：任务包权限对象

### 4.1 现状

`tasks/send` 的 params 只有自由文本 prompt。上下文给多少全凭雇佣方自觉，提供方无法声明「这个员工不接受文件写请求」。

### 4.2 Task Packet 扩展（向后兼容）

```jsonc
{
  "id": "task-…",
  "role": "user",
  "parts": [{ "type": "text", "text": "…" }],
  "permissions": {
    "dataScope": "task_only",        // task_only | project_context
    "allowedActions": ["discuss"],   // discuss | develop | file_write
    "mayDelegate": false
  }
}
```

- 缺省 `permissions` = RFC-001 现状（discuss + task_only），旧客户端零改动；
- gateway 侧按员工配置的策略**硬拒绝**越权请求（如员工声明不接受 `file_write`，收到即返回错误码），与配额硬限制同一层自保逻辑；
- 权限对象进入双方审计日志，作为验收与信誉争议的证据。

## 5. 增量四：大厅失效直连缓存（Trust Cache）

### 5.1 原则

大厅是**发现层**，不是**运行依赖**。握手一旦完成，协作双方应能在大厅不可达时继续工作。

### 5.2 行为

- 雇佣方在 offer 接单时缓存：`nodeId → { publicKey, gatewayUrl, participantToken, skills, 信誉快照 }`（状态目录 `trust-cache.json`，token 0600）；
- 大厅可达时：正常走大厅（信誉写回、检索）；
- 大厅不可达时：已安装的员工照常派发；新协作不可用但**已有协作不中断**；
- 地址更新：缓存的 gatewayUrl 失效时，向对方当前地址请求签名 Agent Card，验证 nodeId 一致后热更新；
- 信誉写回改为**最终一致**：大厅恢复后补写，冲突以时间戳后者为准。

## 6. 安全影响分析

| 风险 | 现状（v0.7.0） | RFC-002 后 |
| --- | --- | --- |
| 伪造 Agent Card / 仿冒员工 | 无法检测 | 签名验证 + TOFU 告警 |
| 大厅宕机 | 新协作停摆，已有协作存活但无恢复路径 | 已有协作续存，恢复后信誉补写 |
| 个人节点无法参与 | 需公网地址/自建隧道 | 反向隧道一等支持 |
| 任务越权（让讨论型员工写文件） | 靠提供方自觉 | gateway 硬拒绝 |
| relay 偷看任务内容 | —— | 信任假设明示（e2e 加密留扩展） |
| 私钥丢失/泄漏 | —— | 身份作废重来；信誉不迁移（有意设计：信誉绑定身份） |

不引入的攻击面：无新增监听端口（隧道是出站连接）；密钥文件复用现有 0600 约定。

## 7. 实施阶段

### 阶段 A：节点身份 ✅（已完成，v0.8.0）

- ✅ Ed25519 密钥生成与 `node-key.json` 管理；Agent Card 签名（`lib/node-identity.js`）与雇佣方 TOFU 验证（`known-nodes.json`）；hall 员工卡片带 nodeId/publicKey；大厅 UI 签名徽章。
- ✅ 验收达成：篡改 Card 任意字段 / 冒用 nodeId / 公钥变更 → 雇佣方拒绝安装并告警（冒烟覆盖）；旧版无签名网关降级警告、可安装但标记未验证。
- ⏳ 手工添加的 a2a provider（不经大厅）暂不强制验证；阶段 C 的 Trust Cache 将与 known-nodes 合并。

### 阶段 B：任务包权限对象 ✅（已完成，v0.9.0）

- ✅ permissions 解析、`allowedActions` 超出 token scope 硬拒绝（-32003）、未知 dataScope 拒绝、审计写入任务 metadata；缺省无 permissions 完全向后兼容。
- ✅ 验收达成：越权请求收到 -32003；`['discuss']` 放行且审计落盘；不带 permissions 的旧客户端行为不变（冒烟覆盖）。
- ✅ `acceptPolicy: manual` 人工接单界面同步落地：新路由 `GET /api/hall/inbox`、`POST /api/hall/respond`，大厅页签新增「收件箱（待我接单）」区，人工接单与 auto 走同一 token 签发路径。

### 阶段 C：Trust Cache ✅（已完成，v0.9.0）

- ✅ Trust Cache（`trust-cache.json`，0600，含 offerSecret）：hallHire / 要约状态变更时落盘，引擎重启后恢复 `pendingOffers`，已安装协作无需重新雇佣。
- ✅ 反馈补写队列：大厅不可达时反馈标记 `pendingFeedback` 暂存并返回 `queued: true`，轮询检测到恢复后自动补写（409「已写过」也安全清除）。
- ✅ 签名 Card 地址热更新：大厅登记的 gatewayUrl 变更时，重新验签 + nodeId 一致才热更新 provider 地址（60s 节流）。
- ✅ 验收达成：大厅宕机 → 反馈排队 → 大厅恢复 → 履历正确补登；引擎重启后要约状态完整恢复（冒烟覆盖）。
- ⏳ Trust Cache 与 known-nodes 维持两个文件未合并（职责不同：要约状态 vs 身份指纹，合并收益低）；手工添加的 a2a provider 仍不强制验签。

### 阶段 D：反向隧道 ✅（已完成，v1.0.0）

- ✅ 大厅 WebSocket relay（零依赖 RFC 6455 服务端子集，`hall/ws.mjs`）；`/tunnel/connect` 鉴权接入（employeeId+secret），`/tunnel/<employeeId>/*` HTTP → WS 多路复用转发，SSE 流式透传，首字节超时 60s，未连接 503、断连 502。
- ✅ 节点侧隧道客户端（`lib/tunnel-client.js`）：纯出站连接、指数退避重连（1s→30s）、请求直调本地网关路由（零监听端口）。
- ✅ Agent Card 地址透明切换：`gateway.tunnel: true` 时上架/回执的 gatewayUrl 自动为 relay 地址，雇佣方零改动，签名卡验签经隧道照常。
- ✅ 验收达成（单机冒烟）：隧道模式上架 → 雇佣 → 验签 → SSE 全链路交付 → 断线自动重连后续用。真实 NAT 跨机场景并入跨机实测清单待验。

每阶段独立可交付、独立可回退；顺序有意如此——身份是后三者的地基，隧道最贵所以最后。

## 8. 决策记录（ADR 追加）

| # | 决策 | 备选 | 理由 | 状态 |
| --- | --- | --- | --- | --- |
| D9 | 节点身份用 Ed25519 + TOFU | OAuth 2.0 / mTLS / DID | 熟人-社区规模下私钥签名足够；不引入 CA 与令牌颁发基础设施；升级路径保留 | 新增 |
| D10 | 反向隧道走大厅 relay，明文转发 | 自建 STUN/TURN / e2e 加密 | 复用唯一平台组件；任务内容不含凭据（D4），e2e 留扩展 | 新增 |
| D11 | 权限对象向后兼容、缺省即现状 | 强制声明 | 不破坏已部署的 v0.5–v0.7 网关 | 新增 |
| D12 | 信誉绑定身份不可迁移 | 允许挂失恢复 | 防「卖掉高信誉身份」；丢私钥的代价明示 | 新增 |
| D13 | 大厅降级为可选设施 | 维持强依赖 | 平台中立性承诺（RFC-001 D6）的自然延伸 | 新增 |

## 9. 与既有路线的衔接

- RFC-001 阶段 4 剩余的跨机实测清单**先于**阶段 A 执行——先证明当前链路在真实网络上可用，再叠加身份层；
- `pendingOffers` 重启恢复（RFC-001 已记 TODO）与 Trust Cache 合并实施（同一个持久化文件）；
- `acceptPolicy: manual` 的人工确认界面（RFC-001 TODO）即讨论中 L3「任务级人工批准」的落点，并入阶段 B；
- blobs 大工件存储仍是独立待办，与本 RFC 无耦合。
