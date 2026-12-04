# AI 圆桌 · DSH 插件

把多个 AI 拉到**同一份上下文**里轮流发言：DSH 本机模型、Kimi、豆包、Cursor 都能上场，每轮都能看到并反驳别人。
插件自带给 DSH 侧栏加一个「AI 圆桌」入口，也可以直接用页面或 agent 工具驱动。

## 接入方式（三类）

| 类型 | 说明 | 需要的凭据 |
| --- | --- | --- |
| `dsh` | 用 **DSH 自己已配置的模型**（`ctx.llm`），模型列表从 DSH 读取 | 无，登录 DSH 即可 |
| `openai` | 任意 OpenAI 兼容接口。预设 Kimi `https://agent-gw.kimi.com/coding/v1`（模型 `k3d1-agent`）、豆包 `https://ark.cn-beijing.volces.com/api/v3` | Base URL + API Key + 模型名 |
| `cursor` | 本机 **Cursor CLI**（`agent -p --output-format stream-json`），消耗你的 Cursor 套餐 | 安装 CLI 并 `agent login` |

同一个 provider 可以被多个角色复用：比如让「审查者」用 `deepseek-reasoner`、「发散者」用 `deepseek-chat`，各自填 `dshModel` 覆盖即可。

## 安装

```powershell
# 在 DSH 里执行（把路径换成本仓库克隆后的绝对路径）
plugin_manager install_bundle  C:\path\to\dsh-ai-roundtable
```

安装后在 DSH 侧栏底部出现「AI 圆桌」按钮，点开即面板；或直接访问 `http://127.0.0.1:50066/ai-roundtable/`。

## 使用

1. 打开面板 → **接入与角色** 选项卡，选提供商、填 Key、点「测试连通」。
2. 回到 **研讨** 选项卡：写话题、轮数、单条上限 tokens，勾选本轮上场的参与者。
3. 点「开始研讨」；运行中可用底部输入框以主持人身份插话，会进入共享上下文。
4. 「导出」出 Markdown 纪要。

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

## 安全

- API Key 只存在 `~/.dsh/ai-roundtable/config.json`，`/api/state` 返回的是打码值（`sk-k••••6ZHO`），前端不回传明文。
- 插件仓库里不要提交 `config.json`（`.gitignore` 已排除），只提交 `config.example.json`。
- Cursor 参与者默认 `--mode ask`，不会改你的文件。

## 已知限制

- Cursor CLI 冷启动 30–90 秒，`api2.cursor.sh` 偶发 `ECONNRESET`，插件会自动重试（默认 3 次）。
- 每轮把累计记录发给所有参与者，轮次越多越慢、越贵；建议 1–3 轮。
- DSH 参与者用 `ctx.llm.stream` 直接对话，**不带 DSH 的工具能力**（它是"路过的模型"，不是 agent）。

## 开发

```powershell
# 离线跑一遍 host 逻辑（不需要 DSH）
node test/smoke.mjs

# 起一个本地预览（桩模型，自动跑一轮）
node test/preview-server.mjs 18799
# 然后打开 http://127.0.0.1:18799/ai-roundtable/
```
