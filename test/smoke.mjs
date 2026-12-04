/**
 * 离线冒烟测试：用桩 ctx（假的 llm / webServer / tools）跑一遍 host 实现，
 * 验证路由、配置、DSH 参与者发言、SSE 事件、工具注册是否接通。
 *
 *   node test/smoke.mjs
 */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const STATE = join(tmpdir(), `ai-roundtable-smoke-${Date.now()}`)
process.env.AI_ROUNDTABLE_STATE = STATE

const routes = []
const tools = []
const bus = []

const fakeLlm = {
  listProviders: () => [
    { id: 'fake', name: 'Fake Provider' },
    { id: 'deepseek', name: 'DeepSeek' },
  ],
  async listModels(provider) {
    return provider === 'fake' ? [{ id: 'fake-1', name: 'Fake 1' }] : [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }]
  },
  async *stream(options) {
    bus.push({ type: 'llm-call', provider: options.provider, model: options.model })
    for (const piece of ['这是', '桩模型', '的发言。']) {
      yield { type: 'text-delta', index: 0, text: piece }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

const ctx = {
  get(name) {
    if (name === 'llm') return fakeLlm
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'fake', model: 'fake-1' }) }
    return undefined
  },
  effect(fn) {
    return fn()
  },
  webServer: {
    register(route) {
      routes.push(route)
      return () => {
        const i = routes.indexOf(route)
        if (i >= 0) routes.splice(i, 1)
      }
    },
  },
  tools: {
    register(def) {
      tools.push(def)
      return () => {
        const i = tools.indexOf(def)
        if (i >= 0) tools.splice(i, 1)
      }
    },
  },
}

function fakeReq(method, url, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method
  req.url = url
  req.headers = {}
  return req
}

function fakeRes() {
  const chunks = []
  const res = {
    statusCode: 200,
    headers: {},
    writeHead(code, headers) {
      this.statusCode = code
      Object.assign(this.headers, headers || {})
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      return true
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.from(String(chunk)))
      this.finished = true
    },
    on() {
      return this
    },
    text() {
      return Buffer.concat(chunks).toString('utf8')
    },
  }
  return res
}

async function call(method, path, body) {
  const handler = routes[0]?.handler
  if (!handler) throw new Error('路由没有注册')
  const res = fakeRes()
  await handler(fakeReq(method, path, body), res)
  return res
}

function assert(cond, label) {
  if (!cond) {
    console.error('✗ ' + label)
    process.exitCode = 1
    throw new Error('断言失败：' + label)
  }
  console.log('✓ ' + label)
}

await fs.mkdir(STATE, { recursive: true })
await fs.writeFile(
  join(STATE, 'config.json'),
  JSON.stringify({
    topic: '测试话题',
    rounds: 1,
    providers: [
      { id: 'dsh', kind: 'dsh', label: 'DSH 本机模型', enabled: true, provider: 'fake', model: 'fake-1' },
      { id: 'kimi', kind: 'openai', label: 'Kimi', enabled: false, baseUrl: '', apiKey: '', model: 'k3d1-agent' },
      { id: 'cursor', kind: 'cursor', label: 'Cursor CLI', enabled: false, cmd: '', model: 'grok-4.7' },
    ],
    participants: [
      { id: 'a', name: '甲', providerId: 'dsh', model: '', color: '#7c8cff', enabled: true, role: '角色甲' },
      { id: 'b', name: '乙', providerId: 'dsh', model: '', color: '#f0b45c', enabled: true, role: '角色乙' },
      { id: 'c', name: '丙', providerId: 'kimi', model: '', color: '#39d3c3', enabled: false, role: '角色丙' },
    ],
  }),
  'utf8',
)

const mod = await import(new URL(`../lib/engine.js?v=${Date.now()}`, import.meta.url).href)
const dispose = mod.setup(ctx)
await new Promise((r) => setTimeout(r, 300))

assert(routes.length === 1 && routes[0].path === '/ai-roundtable', '注册了 /ai-roundtable 前缀路由')
assert(tools.length === 4, `注册了 4 个工具（实际 ${tools.length}）`)

const stateRes = await call('GET', '/ai-roundtable/api/state')
const state = JSON.parse(stateRes.text())
assert(stateRes.statusCode === 200, 'GET /api/state 返回 200')
assert(Array.isArray(state.participants) && state.participants.length === 3, 'state 携带 3 个角色')
assert(state.participants.filter((p) => p.enabled).length === 2, '只有 2 个角色启用')
assert(state.llmAvailable === true, 'llm 服务可用')

const modelsRes = await call('GET', '/ai-roundtable/api/llm/models')
const catalog = JSON.parse(modelsRes.text())
assert(catalog.ok && catalog.providers.length === 2, 'DSH 模型目录可读')
assert(catalog.current?.provider === 'fake', '读到 DSH 当前默认模型')

const startRes = await call('POST', '/ai-roundtable/api/start', { topic: '桩测试', rounds: 1 })
const started = JSON.parse(startRes.text())
assert(started.ok, 'POST /api/start 成功')

for (let i = 0; i < 60; i++) {
  const s = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
  if (s.status === 'done' || s.status === 'error') {
    assert(s.status === 'done', `研讨结束状态为 done（实际 ${s.status}）`)
    assert(s.messages.length === 2, `1 轮 × 2 个启用角色 = 2 条发言（实际 ${s.messages.length}）`)
    assert(s.messages[0].content.includes('桩模型'), 'DSH 参与者拿到了模型输出')
    assert(s.messages[0].name === '甲' && s.messages[1].name === '乙', '发言顺序与参与者顺序一致')
    break
  }
  await new Promise((r) => setTimeout(r, 200))
}

const sayRes = await call('POST', '/ai-roundtable/api/say', { text: '主持人插话' })
assert(JSON.parse(sayRes.text()).ok, '主持人可以插话')

const cfgRes = await call('POST', '/ai-roundtable/api/config', {
  topic: '改过的话题',
  rounds: 3,
  participants: [
    { id: 'a', name: '甲', providerId: 'dsh', color: '#7c8cff', enabled: true, role: '新角色' },
    { id: 'b', name: '乙', providerId: 'dsh', color: '#f0b45c', enabled: true, role: '角色乙' },
  ],
  providers: [{ id: 'kimi', apiKey: 'sk-test-123456789', model: 'k3d1-agent' }],
})
assert(JSON.parse(cfgRes.text()).ok, 'POST /api/config 保存成功')

const masked = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
const kimiState = masked.providers.find((p) => p.id === 'kimi')
assert(kimiState.apiKey === undefined && kimiState.apiKeyMask?.includes('••••'), '返回给前端的 provider 不带明文 key')

const exportRes = await call('GET', '/ai-roundtable/api/export')
assert(JSON.parse(exportRes.text()).markdown.includes('# AI 圆桌'), '导出 Markdown 可用')

dispose()
assert(routes.length === 0, 'dispose 后路由被清理')
assert(tools.length === 0, 'dispose 后工具被清理')

// 回归：包里的 JSON 不能带 UTF-8 BOM（Windows 上 PowerShell 写文件很容易带，
// DSH 读 package.json 会直接报 "Unexpected token '﻿'" 并让整个插件失效）
{
  const root = new URL('..', import.meta.url)
  for (const rel of ['package.json', 'config.example.json', 'locale/zh.json', 'locale/en.json']) {
    const buf = await fs.readFile(new URL(rel, root))
    assert(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `${rel} 不能带 BOM`)
    JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''))
  }
}

await fs.rm(STATE, { recursive: true, force: true })
console.log('\n全部通过 ✓')
