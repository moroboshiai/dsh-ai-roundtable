/**
 * 本地预览服务器：不开 DSH 也能看新 UI 长什么样。
 * 用桩 ctx 把 lib/engine.js 挂到 http://127.0.0.1:18799/ai-roundtable/ 上，
 * 桩模型会返回几段中文发言，用来检查布局、气泡、角色配色与接入面板。
 *
 *   node test/preview-server.mjs [port]
 */
import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PORT = Number(process.argv[2] || 18799)
const STATE = join(tmpdir(), 'ai-roundtable-preview')
process.env.AI_ROUNDTABLE_STATE = STATE

const REPLIES = {
  'fake-a': '**判断：先做「自动总结」，但决议必须留给人。**\n\n- 多 AI 讨论的产出是散点，不总结就等于没结论；\n- 决议一旦自动生效，错误就无法追溯责任人；\n- 自动总结的验收标准是「能否回指原文」，做不到就只做摘要。',
  'fake-b': '我不同意把总结和决议打包。**决议不是模型该产出的东西**，它需要授权链。\n\n更省事的做法：会后一次调用只出「共识／分歧／未决」三栏，每条必须引用发言编号，对不上就丢弃。',
  'fake-c': '从工程角度看，这个平台真正的风险不在模型，而在**上下文拼接**：轮次一多，token 成本和非确定性都会放大。\n\n建议：单轮增量总结 + 冻结上下文，别每轮重发全文。',
}

const fakeLlm = {
  listProviders: () => [
    { id: 'deepseek', name: 'DeepSeek 官方' },
    { id: 'kimi', name: 'Kimi' },
    { id: 'ark', name: '火山方舟' },
  ],
  async listModels(provider) {
    const table = {
      deepseek: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
      kimi: [{ id: 'k3d1-agent', name: 'Kimi K3.1 Pro' }],
      ark: [{ id: 'doubao-seed-1-6', name: '豆包 Seed 1.6' }],
    }
    return table[provider] || []
  },
  async *stream(options) {
    const text = REPLIES[options.model] || '（预览）这是一段桩发言。'
    for (const piece of text.match(/[\s\S]{1,6}/g) || []) {
      await new Promise((r) => setTimeout(r, 8))
      yield { type: 'text-delta', index: 0, text: piece }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

const routes = []
const ctx = {
  get(name) {
    if (name === 'llm') return fakeLlm
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
    return undefined
  },
  effect: (fn) => fn(),
  webServer: { register: (r) => (routes.push(r), () => {}) },
  tools: { register: () => () => {} },
}

await fs.mkdir(STATE, { recursive: true })
await fs.writeFile(
  join(STATE, 'config.json'),
  JSON.stringify(
    {
      topic: '要不要给这个多 AI 圆桌加「自动总结 + 决议」功能？',
      rounds: 1,
      providers: [
        { id: 'dsh', kind: 'dsh', label: 'DSH 本机模型', enabled: true, provider: 'deepseek', model: 'deepseek-chat' },
        { id: 'kimi', kind: 'openai', label: 'Kimi（月之暗面）', enabled: true, baseUrl: 'https://agent-gw.kimi.com/coding/v1', model: 'k3d1-agent', apiKeyMask: 'sk-k••••6ZHO' },
        { id: 'doubao', kind: 'openai', label: '豆包（火山方舟）', enabled: false, baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-250615' },
        { id: 'cursor', kind: 'cursor', label: 'Cursor CLI', enabled: true, cmd: '%LOCALAPPDATA%\\cursor-agent\\agent.cmd', model: 'grok-4.7', workspace: 'D:\\ws' },
      ],
      participants: [
        { id: 'kimi', name: 'Kimi', providerId: 'dsh', model: 'fake-a', color: '#7c8cff', enabled: true, role: '理性、结构化的分析者' },
        { id: 'dsh', name: 'DSH', providerId: 'dsh', model: 'fake-b', color: '#f0b45c', enabled: true, role: '工程落地视角的审查者' },
        { id: 'cursor', name: 'Cursor', providerId: 'dsh', model: 'fake-c', color: '#39d3c3', enabled: true, role: '成本与可验证性审查者' },
      ],
    },
    null,
    2,
  ),
  'utf8',
)

const mod = await import(new URL(`../lib/engine.js?v=${Date.now()}`, import.meta.url).href)
mod.setup(ctx)

// 引擎初始化后会在状态目录生成 API 访问令牌；自动跑一轮的请求需要携带
await new Promise((r) => setTimeout(r, 300))
const TOKEN = await fs.readFile(join(STATE, 'auth-token.txt'), 'utf8').then((t) => t.trim()).catch(() => '')

const server = createServer(async (req, res) => {
  const handler = routes[0]?.handler
  if (!handler) {
    res.writeHead(503).end('plugin not mounted')
    return
  }
  await handler(req, res)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`预览： http://127.0.0.1:${PORT}/ai-roundtable/`)
})

// 自动跑一轮，让页面有内容
setTimeout(async () => {
  const base = `http://127.0.0.1:${PORT}/ai-roundtable`
  const q = `?token=${encodeURIComponent(TOKEN)}`
  await fetch(`${base}/api/start${q}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: '要不要给这个多 AI 圆桌加「自动总结 + 决议」功能？', rounds: 1 }),
  }).catch(() => {})
  for (let i = 0; i < 120; i++) {
    const s = await fetch(`${base}/api/state${q}`).then((r) => r.json()).catch(() => null)
    if (s && (s.status === 'done' || s.status === 'error')) {
      console.log('预览数据就绪：', s.status, s.messages.length, '条')
      break
    }
    await new Promise((r) => setTimeout(r, 250))
  }
}, 400)
