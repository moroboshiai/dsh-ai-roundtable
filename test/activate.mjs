/**
 * 用桩 ctx 加载插件入口 index.js（热重载外壳），验证真实激活路径。
 * 与 smoke.mjs 的区别：这个测的是"DSH 会怎么加载我们"，
 * 包括动态 import、ctx.effect、以及 2 秒轮询文件变更。
 *
 *   node test/activate.mjs
 */
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const STATE = join(tmpdir(), 'ai-roundtable-activate')
process.env.AI_ROUNDTABLE_STATE = STATE
await fs.mkdir(STATE, { recursive: true })

const routes = []
const tools = []
let effectCount = 0
let effectDispose = []

const ctx = {
  get(name) {
    if (name === 'llm') return {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      async listModels() { return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
      async *stream() { yield { type: 'text-delta', index: 0, text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } },
    }
    if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
    return undefined
  },
  effect(fn) {
    effectCount++
    try {
      const d = fn()
      if (typeof d === 'function') effectDispose.push(d)
      return d
    } catch (err) {
      console.error('effect 抛错:', err)
      throw err
    }
  },
  webServer: { register: (r) => { routes.push(r); return () => {} } },
  tools: { register: (def) => { tools.push(def); return () => {} } },
}

const entry = new URL('../index.js', import.meta.url).href
console.log('加载入口:', entry)
const mod = await import(entry)
console.log('导出 keys:', Object.keys(mod).join(', '))
if (typeof mod.apply !== 'function') throw new Error('没有导出 apply()')

await mod.apply(ctx, {})
console.log('apply() 返回后，effect 调用次数:', effectCount)

// 等待动态 import 完成
for (let i = 0; i < 40; i++) {
  if (routes.length) break
  await new Promise((r) => setTimeout(r, 100))
}

console.log('路由数:', routes.length, routes.map((r) => `${r.kind}:${r.path}`).join(','))
console.log('工具数:', tools.length, tools.map((t) => t.name).join(','))
if (!routes.length) {
  console.error('✗ 200ms 内没有注册路由')
  process.exit(1)
}

// 直接打一次 state，确认引擎可用
const route = routes[0]
const req = { method: 'GET', url: '/ai-roundtable/api/state', headers: {} }
const chunks = []
const res = {
  statusCode: 0,
  headers: {},
  writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers || {}); return this },
  write(c) { chunks.push(c); return true },
  end(c) { if (c) chunks.push(c); this.ended = true; return this },
  getHeader() { return undefined },
  headersSent: false,
}
await route.handler(req, res)
const body = Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(String(c))))).toString('utf8')
console.log('GET /api/state →', res.statusCode, body.slice(0, 160).replace(/\s+/g, ' '))

// 轮询逻辑存在性：等 2.5 秒不应崩溃
await new Promise((r) => setTimeout(r, 2500))
console.log('✓ 激活路径通过（含 2.5s 轮询存活）')
process.exit(0)
