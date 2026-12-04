# @local/dsh-ai-roundtable

给 DSH 用的本地多智能体圆桌插件：**Kimi（官方 API）** 与 **Cursor（本机 Cursor CLI）** 在同一份上下文里轮流发言、互相反驳，人在旁边随时插话。

## 组成

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 侧：圆桌引擎（Kimi SSE + Cursor CLI）、`/ai-roundtable` 路由、4 个 agent 工具 |
| `client.js` | Client 侧：左侧栏底部「AI 圆桌」按钮 + `shell.overlay` 浮层面板（内嵌同源 `iframe`） |
| `web/index.html` | 面板页面（同源、相对 API 路径），即原独立版 UI |
| `config.json` | 默认话题/轮数/角色、Kimi 凭据、Cursor CLI 路径与参数 |
| `cordis.patch.yml` | bundle 声明：`- insert: [{ id: ai-roundtable, name: '@local/dsh-ai-roundtable' }]` |

## 安装

```powershell
git clone https://github.com/moroboshiai/dsh-ai-roundtable.git
# 然后在 DSH 里用插件管理器安装（绝对路径）
plugin_manager { action: "install_bundle", target: "<仓库克隆后的绝对路径>" }
```

安装后 entryId 为 `include:ai-roundtable`，界面出现在会话页左侧栏底部。

前置条件：

- **Kimi**：Coding API key（`https://agent-gw.kimi.com/coding/v1`），写进 `config.json` 或 `AI_ROUNDTABLE_KIMI_KEY`
- **Cursor**：本机已安装并登录 Cursor CLI —— `irm 'https://cursor.com/install?win32=true' | iex`，然后 `agent login`，`agent status` 显示 `✓ Logged in` 即可

## 两个入口

1. **面板**：左侧栏底部「AI 圆桌」按钮 / 直接访问 `http://127.0.0.1:50066/ai-roundtable/`
2. **工具**：`roundtable_start` / `roundtable_status` / `roundtable_say` / `roundtable_stop`

## 会话与状态

- 共享上下文：`~/.dsh/ai-roundtable/session.json`
- 前两位参与者：`kimi`（`k3d1-agent`）、`cursor`（`--mode ask --trust --model grok-4.7`）
- Cursor 偶发 `ECONNRESET`，按 `config.json` 的 `cursor.retries`（默认 3）自动重试

## 注意

Host 侧代码改动需要重启 DSH 才能完全生效（Cordis 只认 `ctx.effect` 释放资源；本插件已用单例 + `ctx.effect` 避免重复注册路由）。

## 安全

- `config.json` 含有 Kimi API Key，已被 `.gitignore` 排除，**不要提交**。首次使用请 `cp config.example.json config.json` 后填自己的值。
- 也可以用环境变量覆盖，避免把密钥写进文件：`AI_ROUNDTABLE_KIMI_KEY`、`AI_ROUNDTABLE_KIMI_MODEL`、`AI_ROUNDTABLE_CURSOR_CMD`、`AI_ROUNDTABLE_CURSOR_WORKSPACE`、`AI_ROUNDTABLE_CURSOR_MODEL`。
- Cursor CLI 使用你本机已登录的账号额度，`--mode ask` + `--trust` 只读运行，不会修改工作区文件。
