/**
 * 离线冒烟测试：用桩 ctx（假的 llm / webServer / tools）跑一遍 host 实现，
 * 验证路由、配置、DSH 参与者发言、SSE 事件、工具注册是否接通。
 *
 *   node test/smoke.mjs
 */
import { promises as fs } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const STATE = join(tmpdir(), `ai-roundtable-smoke-${Date.now()}`)
process.env.AI_ROUNDTABLE_STATE = STATE

const routes = []
const tools = []
const bus = []

// devteam 回归用桩钩子（REVIEW-v1 P0-2）：PLAN_OVERRIDE 覆盖任务分解输出；FAIL_DEVELOP 里的任务 id 开发派发时抛错
let PLAN_OVERRIDE = null
const FAIL_DEVELOP = new Set()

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
    const prompt = options.messages?.[0]?.content?.map((x) => x.text || '').join('') || ''
    const pieces = prompt.includes('你是本场研讨的主持人')
      ? [prompt.includes('已有辩论：\n【甲】') ? '{\"speakers\":[],\"focus\":[],\"stop\":true,\"reason\":\"关键问题已得到回应\"}' : '{\"speakers\":[\"a\"],\"focus\":[\"验证核心假设\"],\"stop\":false,\"reason\":\"只需提案作者补充\"}']
      : prompt.includes('只输出 JSON 数组')
        ? [PLAN_OVERRIDE || '[{\"id\":\"t1\",\"title\":\"骨架\",\"desc\":\"搭建骨架\",\"files\":[\"src/demo.txt\"],\"deps\":[],\"assignee\":\"a\"},{\"id\":\"t2\",\"title\":\"填充\",\"desc\":\"基于骨架填充\",\"files\":[\"src/demo.txt\"],\"deps\":[\"t1\"],\"assignee\":\"b\"}]']
        : prompt.includes('完成你的开发任务')
          ? (() => {
              const m = prompt.match(/你的开发任务：(\S+)/)
              if (m && FAIL_DEVELOP.has(m[1])) throw new Error('桩模型故障（测试注入）')
              return ['```file:src/demo.txt\n这是产出文件\n```']
            })()
          : ['这是', '桩模型', '的发言。']
    for (const piece of pieces) {
      yield { type: 'text-delta', index: 0, text: piece }
    }
    yield { type: 'usage', usage: { promptTokens: 10, completionTokens: 5 } }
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

let TOKEN = ''

function fakeReq(method, url, body, headers = {}) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method
  req.url = url
  req.headers = { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }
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

async function call(method, path, body, { auth = true, headers = {} } = {}) {
  const handler = routes[0]?.handler
  if (!handler) throw new Error('路由没有注册')
  if (auth && TOKEN) headers = { 'x-roundtable-token': TOKEN, ...headers }
  const res = fakeRes()
  await handler(fakeReq(method, path, body, headers), res)
  return res
}

async function waitFinished(limit = 100) {
  for (let i = 0; i < limit; i++) {
    const s = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
    if (s.status === 'done' || s.status === 'error') return s
    await new Promise((r) => setTimeout(r, 150))
  }
  return null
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
    workflow: 'council',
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
    gateway: {
      enabled: true,
      name: '桩员工',
      providerId: 'dsh',
      role: '测试角色',
      tokens: [
        { id: 't1', token: 'gw-token-1', scope: 'discuss', quota: { maxTasks: 2 } },
        { id: 't2', token: 'gw-token-2', scope: 'discuss', quota: { maxTasks: 10 } },
      ],
    },
  }),
  'utf8',
)

const mod = await import(new URL(`../lib/engine.js?v=${Date.now()}`, import.meta.url).href)
let dispose = mod.setup(ctx)
await new Promise((r) => setTimeout(r, 300))

assert(routes.length === 1 && routes[0].path === '/ai-roundtable', '注册了 /ai-roundtable 前缀路由')
assert(tools.length === 4, `注册了 4 个工具（实际 ${tools.length}）`)

// 安全前置：访问令牌生成与 API 鉴权
TOKEN = (await fs.readFile(join(STATE, 'auth-token.txt'), 'utf8')).trim()
assert(TOKEN.length >= 16, '首次启动生成了 API 访问令牌')
{
  const noAuth = await call('GET', '/ai-roundtable/api/state', null, { auth: false })
  assert(noAuth.statusCode === 401, '缺少令牌时 GET /api/state 返回 401')
  const badAuth = await call('POST', '/ai-roundtable/api/start', { topic: 'x' }, { auth: false, headers: { 'x-roundtable-token': 'wrong-token-value' } })
  assert(badAuth.statusCode === 401, '错误令牌的 POST 同样返回 401')
  const formPost = await call('POST', '/ai-roundtable/api/config', { topic: 'x' }, { headers: { 'content-type': 'text/plain' } })
  assert(formPost.statusCode === 415, '非 JSON Content-Type 的 POST 被拒绝（415）')
}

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
    assert(s.messages.length === 9, `动态主持流程应产生 9 条阶段发言（实际 ${s.messages.length}）`)
    assert(s.messages.slice(0, 2).every((m) => m.content.includes('桩模型')), '提案阶段两位参与者都拿到模型输出')
    assert(s.messages.slice(0, 2).every((m) => ['甲', '乙'].includes(m.name)) && s.messages[0].name !== s.messages[1].name, '提案阶段两位启用参与者均完成发言（并行派发，记录按完成序）')
    assert(s.messages.some((m) => m.stage === 'proposal') && s.messages.some((m) => m.stage === 'consensus'), '消息带有提案与共识阶段标记')
    assert(s.messages.some((m) => m.stage === 'moderator'), '主持人制定了动态辩论计划')
    assert(s.messages.filter((m) => m.stage === 'debate').length === 1 && s.messages.find((m) => m.stage === 'debate').speaker === 'a', '主持人只调度被选中的参与者进入辩论')
    assert(s.stageResults.moderation[0].plan.focus[0] === '验证核心假设', '主持决策被结构化解析并保留')
    assert(s.metrics.calls === 9 && s.metrics.estimatedInputTokens > 0, '记录调用次数与输入 Token 估算')
    assert(s.metrics.actualInputTokens === 90 && s.metrics.actualOutputTokens === 45, '聚合模型返回的实际 Token 用量')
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

const dynamicStart = JSON.parse((await call('POST', '/ai-roundtable/api/start', { topic: '提前收敛测试', rounds: 3, workflow: 'council' })).text())
assert(dynamicStart.ok, '多轮动态主持测试可以启动')
for (let i = 0; i < 80; i++) {
  const s = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
  if (s.status === 'done' || s.status === 'error') {
    assert(s.status === 'done', `动态主持测试正常结束（实际 ${s.status}）`)
    assert(s.messages.filter((m) => m.stage === 'debate').length === 1, '主持人判断分歧已收敛后不再安排下一轮辩论')
    assert(s.stageResults.moderation.at(-1).plan.stop === true, '主持人复核结果包含 stop=true')
    const report = JSON.parse((await call('GET', '/ai-roundtable/api/export')).text())
    assert(report.markdown.includes('主持人调度记录') && report.markdown.includes('阶段复核'), 'Markdown 导出包含主持人调度轨迹')
    break
  }
  await new Promise((r) => setTimeout(r, 100))
}

const legacyStart = JSON.parse((await call('POST', '/ai-roundtable/api/start', { topic: '传统模式回归', rounds: 1, workflow: 'roundtable' })).text())
assert(legacyStart.ok, '传统自由讨论模式可以启动')
for (let i = 0; i < 60; i++) {
  const s = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
  if (s.status === 'done' || s.status === 'error') {
    assert(s.status === 'done' && s.messages.length === 2, '传统模式仍按启用角色逐一发言')
    break
  }
  await new Promise((r) => setTimeout(r, 100))
}

const exportRes = await call('GET', '/ai-roundtable/api/export')
assert(JSON.parse(exportRes.text()).markdown.includes('# AI 圆桌'), '导出 Markdown 可用')

// mode: gateway（提供方网关，RFC-001 阶段 2）
const card = JSON.parse((await call('GET', '/ai-roundtable/gateway/.well-known/agent-card.json', null, { auth: false })).text())
assert(card.name === '桩员工' && card.endpoints?.rpc === '/ai-roundtable/gateway/a2a', '网关暴露 Agent Card')
assert(/^nd_[0-9a-f]{24}$/.test(card.nodeId || '') && card.publicKey && card.signature, 'Agent Card 携带节点身份与签名（RFC-002 阶段 A）')

// 节点身份单元测试：签名 → 验证 / 篡改拒绝 / TOFU 公钥变更拒绝
{
  const nid = await import(new URL(`../lib/node-identity.js?v=${Date.now()}`, import.meta.url).href)
  const idA = await nid.loadOrCreateIdentity(STATE)
  const idA2 = await nid.loadOrCreateIdentity(STATE)
  assert(idA.nodeId === idA2.nodeId, '节点身份持久化：二次加载得到同一 nodeId')
  const signed = nid.signCard(idA, { name: '测试员工', skills: ['x'] })
  assert(nid.verifyCard(signed).ok === true, '签名卡片通过校验')
  const tampered = { ...signed, name: '被篡改的员工' }
  assert(nid.verifyCard(tampered).ok === false, '篡改卡片任意字段后校验失败')
  const wrongId = { ...signed, nodeId: 'nd_' + '0'.repeat(24) }
  assert(nid.verifyCard(wrongId).ok === false, 'nodeId 与公钥不匹配被拒绝')
  const unsigned = nid.verifyCard({ name: '旧版员工', skills: [] })
  assert(unsigned.ok === true && unsigned.unsigned === true, '无签名卡片返回 unsigned 标记（由调用方决定降级策略）')
  const missingFields = nid.verifyCard({ signature: signed.signature, name: '缺字段' })
  assert(missingFields.ok === false && /缺少/.test(missingFields.reason || ''), '签名卡片缺少 publicKey/nodeId 被拒绝')
  const known = {}
  assert(nid.tofuCheck(known, nid.verifyCard(signed)).ok === true, 'TOFU 首次登记通过')
  const fs2 = await import('node:fs/promises')
  const dir2 = join(STATE, 'node2')
  await fs2.mkdir(dir2, { recursive: true })
  const idB = await nid.loadOrCreateIdentity(dir2)
  const forged = nid.signCard(idB, { name: '冒充者', skills: ['x'] })
  forged.nodeId = signed.nodeId // 冒充者冒用受害者 nodeId → nodeId 与公钥不匹配
  assert(nid.verifyCard(forged).ok === false, '冒用 nodeId 的假卡被拒绝')
  const engineCardV = nid.verifyCard(card)
  assert(engineCardV.ok && engineCardV.nodeId === card.nodeId, '运行中网关的签名卡通过独立校验')
}

const gwRpc = (id, text, token = 'gw-token-1') =>
  call(
    'POST',
    '/ai-roundtable/gateway/a2a',
    { jsonrpc: '2.0', id, method: 'tasks/send', params: { id: `gw-${id}`, role: 'user', parts: [{ type: 'text', text }] } },
    { auth: false, headers: { authorization: `Bearer ${token}` } },
  )

const noGrant = JSON.parse((await gwRpc(0, '无凭据任务', 'wrong-token')).text())
assert(noGrant.error?.code === -32001, '错误雇佣 token 被网关拒绝')

const done1 = JSON.parse((await gwRpc(1, '任务一')).text())
assert(done1.result?.status?.state === 'completed' && done1.result.artifacts[0].text.includes('桩模型'), '网关任务返回员工输出（模型在提供方侧执行）')
assert(done1.result.metadata?.quota?.tasksUsed === 1, '网关记录配额用量')

await gwRpc(2, '任务二')
const over = JSON.parse((await gwRpc(3, '任务三')).text())
assert(over.error?.code === -32040 && /配额/.test(over.error.message), '超出 maxTasks 被网关配额硬限制')

// A2A 客户端适配器（雇佣方侧）：真实 HTTP 全链路（适配器 → 网关 → 提供方模型 → 交付）
{
  const server = createServer((req, res) => routes[0].handler(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  try {
    const a2a = await import(new URL(`../lib/provider-a2a.js?v=${Date.now()}`, import.meta.url).href)
    const env = {
      combinedSignal(outer, ms, msg) {
        const ctrl = new AbortController()
        if (outer) outer.addEventListener('abort', () => ctrl.abort(), { once: true })
        const t = ms ? setTimeout(() => ctrl.abort(new Error(msg || 'timeout')), ms) : null
        return { signal: ctrl.signal, clear: () => clearTimeout(t) }
      },
    }
    const prov = { id: 'r', kind: 'a2a', label: '远程桩员工', baseUrl: `http://127.0.0.1:${port}/ai-roundtable/gateway`, apiKey: 'gw-token-2' }
    assert(a2a.ready(env, {}, prov) === true, 'a2a 适配器就绪检查（网关地址 + 雇佣 token）')
    const remoteCard = await a2a.fetchAgentCard(env, prov)
    assert(remoteCard?.name === '桩员工', '客户端通过 HTTP 拉到远程员工 Agent Card')
    let deltas = ''
    let deltaCalls = 0
    const out = await a2a.dispatch(env, { id: 'r', name: '远程桩员工', providerId: 'r' }, prov, '请分析这个议题', {
      onDelta: (t) => {
        deltas += t
        deltaCalls++
      },
      onNote: () => {},
      onThinking: () => {},
      onUsage: () => {},
      signal: undefined,
    })
    assert(out.includes('桩模型') && deltas === out, 'A2A 全链路：雇佣方适配器 → 网关 → 提供方模型 → 交付')
    assert(deltaCalls > 1, `流式派发收到多次增量（实际 ${deltaCalls} 次）`)
  } finally {
    server.closeIdleConnections?.()
    server.close()
  }
}

// 兼容回退：只认 tasks/send 的旧网关
{
  const legacy = createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      let body = {}
      try { body = JSON.parse(data || '{}') } catch { /* ignore */ }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (body.method !== 'tasks/send') {
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32601, message: '不支持的方法' } }))
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { id: body.params?.id, status: { state: 'completed' }, artifacts: [{ type: 'text', text: '旧网关交付' }] } }))
    })
  })
  await new Promise((r) => legacy.listen(0, '127.0.0.1', r))
  try {
    const a2a = await import(new URL(`../lib/provider-a2a.js?v=${Date.now()}`, import.meta.url).href)
    const env = {
      combinedSignal(outer, ms, msg) {
        const ctrl = new AbortController()
        if (outer) outer.addEventListener('abort', () => ctrl.abort(), { once: true })
        const t = ms ? setTimeout(() => ctrl.abort(new Error(msg || 'timeout')), ms) : null
        return { signal: ctrl.signal, clear: () => clearTimeout(t) }
      },
    }
    const out = await a2a.dispatch(env, { id: 'x', name: 'x' }, { label: '旧网关', baseUrl: `http://127.0.0.1:${legacy.address().port}`, apiKey: 'k' }, '任务', {
      onDelta: () => {},
      onNote: () => {},
      onThinking: () => {},
      onUsage: () => {},
      signal: undefined,
    })
    assert(out === '旧网关交付', '网关不支持流式时自动回退 tasks/send')
  } finally {
    legacy.closeIdleConnections?.()
    legacy.close()
  }
}

// 阶段 3：AI 员工大厅（Hall Service · RFC-001）
{
  const { startHall } = await import(new URL('../hall/server.mjs', import.meta.url).href)
  const hall = await startHall({ port: 0, dataFile: join(STATE, 'hall-data.json') })
  const gwServer = createServer((req, res) => routes[0].handler(req, res))
  await new Promise((r) => gwServer.listen(0, '127.0.0.1', r))
  try {
    const hallUrl = `http://127.0.0.1:${hall.port}`
    // 大厅基础接口（模拟另一位提供方直连上架）
    const pub = await (await fetch(`${hallUrl}/employees`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '直连员工', skills: ['sql'], gatewayUrl: 'http://example/gw' }) })).json()
    assert(pub.ok && pub.id && pub.secret, '大厅接受员工上架并签发写保护 secret')
    const filtered = await (await fetch(`${hallUrl}/employees?skill=sql`)).json()
    assert(filtered.length === 1 && filtered[0].secret === undefined, '大厅可按技能检索且不泄漏 secret')

    // 大厅层完整握手 + 信誉写回
    const off = await (await fetch(`${hallUrl}/offers`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ employeeId: pub.id, slotRole: '后端', quota: { maxTasks: 3 } }) })).json()
    assert(off.ok && off.offerSecret, '雇佣方在大厅创建要约')
    const inboxRows = await (await fetch(`${hallUrl}/offers/inbox?employeeId=${pub.id}&secret=${encodeURIComponent(pub.secret)}`)).json()
    assert(inboxRows.length === 1 && inboxRows[0].status === 'pending' && inboxRows[0].offerSecret === undefined, '提供方收件箱收到要约且不泄漏 offerSecret')
    await (await fetch(`${hallUrl}/offers/${off.id}/respond`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: pub.secret, accept: true, participantToken: 'tok-1', gatewayUrl: 'http://example/gw' }) })).json()
    const got = await (await fetch(`${hallUrl}/offers/${off.id}?secret=${encodeURIComponent(off.offerSecret)}`)).json()
    assert(got.status === 'accepted' && got.acceptance.participantToken === 'tok-1', '雇佣方拿到接单回执（含雇佣 token）')
    await (await fetch(`${hallUrl}/offers/${off.id}/feedback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: off.offerSecret, accepted: true, rating: 5 }) })).json()
    const rep = await (await fetch(`${hallUrl}/employees/${pub.id}`)).json()
    assert(rep.reputation.tasks === 1 && rep.reputation.rating === 5, '验收反馈写回员工履历')

    // 插件接入大厅：提供方自动上架 + 雇佣方要约 + 自动接单安装（同一引擎双角色）
    await call('POST', '/ai-roundtable/api/config', {
      hall: { url: hallUrl, publish: true, pollMs: 300 },
      gateway: { publicUrl: `http://127.0.0.1:${gwServer.address().port}/ai-roundtable/gateway`, acceptPolicy: 'auto' },
    })
    let emp = null
    for (let i = 0; i < 40; i++) {
      const l = await (await fetch(`${hallUrl}/employees`)).json()
      emp = l.find((e) => e.name === '桩员工')
      if (emp) break
      await new Promise((r) => setTimeout(r, 200))
    }
    assert(emp && emp.gatewayUrl.includes('/ai-roundtable/gateway'), '插件作为提供方自动上架员工到大厅')

    const hired = JSON.parse((await call('POST', '/ai-roundtable/api/hall/hire', { employeeId: emp.id, slotRole: '分析者', maxTasks: 5 })).text())
    assert(hired.ok, '雇佣方通过插件 API 发起雇佣要约')

    let installed = null
    for (let i = 0; i < 50; i++) {
      const s = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
      installed = s.providers.find((p) => p.kind === 'a2a' && p.id.startsWith('hall-'))
      if (installed) break
      await new Promise((r) => setTimeout(r, 200))
    }
    assert(installed && installed.ready === true, '要约被提供方自动接单，远程员工自动安装为 a2a provider')
    assert(installed.verified === true && /^nd_/.test(installed.nodeId || ''), '安装前完成签名卡 TOFU 验证并记录 nodeId')
    assert(/^nd_/.test(emp.nodeId || '') && emp.publicKey, '大厅员工卡片携带节点身份')
    const st = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
    assert(st.participants.some((p) => p.id === installed.id && p.enabled), '远程员工自动加入参与者列表')

    // 等要约状态落为 installed（安装广播早于状态落位，直接发反馈可能踩到 pending）
    let offers = null
    for (let i = 0; i < 30; i++) {
      offers = JSON.parse((await call('GET', '/ai-roundtable/api/hall/offers')).text())
      if (offers.offers?.some((o) => o.status === 'installed')) break
      await new Promise((r) => setTimeout(r, 200))
    }
    assert(offers.offers.some((o) => o.status === 'installed'), '要约状态落位为 installed')

    // 验收反馈经插件 API 写回大厅履历
    const fb = JSON.parse((await call('POST', '/ai-roundtable/api/hall/feedback', { accepted: true, rating: 4 })).text())
    assert(fb.ok && fb.results.every((r) => r.ok), '插件 API 把验收反馈写回大厅')
    const empAfter = await (await fetch(`${hallUrl}/employees/${emp.id}`)).json()
    assert(empAfter.reputation.tasks === 1 && empAfter.reputation.rating === 4, '员工履历累计任务数与评分')
  } finally {
    gwServer.closeIdleConnections?.()
    gwServer.close()
    hall.server.close()
  }
}

// RFC-002 阶段 B：任务包权限对象（gateway 硬拒绝越权，缺省向后兼容）
{
  const gwRpcP = (id, permissions) =>
    call(
      'POST',
      '/ai-roundtable/gateway/a2a',
      { jsonrpc: '2.0', id, method: 'tasks/send', params: { id: `perm-${id}`, role: 'user', parts: [{ type: 'text', text: '权限测试' }], permissions } },
      { auth: false, headers: { authorization: 'Bearer gw-token-2' } },
    )
  const denied = JSON.parse((await gwRpcP(1, { allowedActions: ['develop', 'file_write'], dataScope: 'task_only' })).text())
  assert(denied.error?.code === -32003, '权限对象超出 token 授权范围被硬拒绝（-32003）')
  const allowed = JSON.parse((await gwRpcP(2, { allowedActions: ['discuss'], dataScope: 'task_only' })).text())
  assert(allowed.result?.status?.state === 'completed' && allowed.result.metadata?.permissions?.dataScope === 'task_only', '权限对象在授权范围内放行并记入审计元数据')
  const legacy = JSON.parse((await gwRpcP(3, undefined)).text())
  assert(legacy.result?.status?.state === 'completed', '不带权限对象的旧客户端行为不变（向后兼容）')
}

// RFC-002 阶段 B/C：人工接单 + Trust Cache（重启恢复 + 反馈补写）
{
  const { startHall } = await import(new URL('../hall/server.mjs', import.meta.url).href)
  const hall2 = await startHall({ port: 0, dataFile: join(STATE, 'hall-data.json') })
  const gw2 = createServer((req, res) => routes[0].handler(req, res))
  await new Promise((r) => gw2.listen(0, '127.0.0.1', r))
  try {
    const hall2Url = `http://127.0.0.1:${hall2.port}`
    await call('POST', '/ai-roundtable/api/config', {
      hall: { url: hall2Url, publish: true, pollMs: 300 },
      gateway: { publicUrl: `http://127.0.0.1:${gw2.address().port}/ai-roundtable/gateway`, acceptPolicy: 'auto' },
    })
    let emp = null
    for (let i = 0; i < 40; i++) {
      const l = await (await fetch(`${hall2Url}/employees`)).json()
      emp = l.find((e) => e.name === '桩员工')
      if (emp) break
      await new Promise((r) => setTimeout(r, 200))
    }
    assert(emp && /^nd_/.test(emp.nodeId || ''), '大厅重连后员工重新上架且带节点身份')

    // 人工接单流：切 manual，直连大厅发要约 → 收件箱出现 → API 接单 → token 可用
    await call('POST', '/ai-roundtable/api/config', { gateway: { acceptPolicy: 'manual' } })
    const off2 = await (await fetch(`${hall2Url}/offers`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ employeeId: emp.id, slotRole: '人工通道', quota: { maxTasks: 2 } }) })).json()
    await new Promise((r) => setTimeout(r, 700)) // 等一个轮询周期确认 auto 没有越权接单
    const ib = JSON.parse((await call('GET', '/ai-roundtable/api/hall/inbox')).text())
    assert(ib.ok && ib.offers.some((o) => o.id === off2.id), 'manual 策略下要约进入收件箱等待人工确认')
    const stillPending = await (await fetch(`${hall2Url}/offers/${off2.id}?secret=${encodeURIComponent(off2.offerSecret)}`)).json()
    assert(stillPending.status === 'pending', 'manual 策略下插件不自动接单')
    const acc = JSON.parse((await call('POST', '/ai-roundtable/api/hall/respond', { offerId: off2.id, accept: true })).text())
    assert(acc.ok && acc.accepted === true, '人工接单 API 签发 token 并回执')
    const got2 = await (await fetch(`${hall2Url}/offers/${off2.id}?secret=${encodeURIComponent(off2.offerSecret)}`)).json()
    assert(got2.status === 'accepted' && got2.acceptance?.participantToken, '人工接单后雇佣方拿到回执')
    const manualTask = JSON.parse((await call(
      'POST',
      '/ai-roundtable/gateway/a2a',
      { jsonrpc: '2.0', id: 9, method: 'tasks/send', params: { id: 'manual-1', role: 'user', parts: [{ type: 'text', text: '人工通道任务' }] } },
      { auth: false, headers: { authorization: `Bearer ${got2.acceptance.participantToken}` } },
    )).text())
    assert(manualTask.result?.status?.state === 'completed', '人工接单签发的 token 可直接派任务')
    await call('POST', '/ai-roundtable/api/config', { gateway: { acceptPolicy: 'auto' } })

    // 反馈补写：大厅宕机时反馈排队，恢复后自动补写
    const hired2 = JSON.parse((await call('POST', '/ai-roundtable/api/hall/hire', { employeeId: emp.id, slotRole: '补写测试', maxTasks: 3 })).text())
    assert(hired2.ok, '发起第二份要约（用于反馈补写测试）')
    let installed2 = false
    for (let i = 0; i < 50; i++) {
      const o = JSON.parse((await call('GET', '/ai-roundtable/api/hall/offers')).text())
      if (o.offers.filter((x) => x.status === 'installed').length >= 2) { installed2 = true; break }
      await new Promise((r) => setTimeout(r, 200))
    }
    assert(installed2, '第二份要约完成安装')
    hall2.server.close()
    await new Promise((r) => setTimeout(r, 300))
    const fbq = JSON.parse((await call('POST', '/ai-roundtable/api/hall/feedback', { accepted: true, rating: 5 })).text())
    assert(fbq.queued === true, '大厅不可达时反馈进入补写队列')
    const hall3 = await startHall({ port: hall2.port, dataFile: join(STATE, 'hall-data.json') })
    let rep2 = null
    for (let i = 0; i < 40; i++) {
      rep2 = await (await fetch(`${hall2Url}/employees/${emp.id}`)).json().catch(() => null)
      if (rep2 && rep2.reputation.tasks >= 2) break
      await new Promise((r) => setTimeout(r, 300))
    }
    assert(rep2 && rep2.reputation.tasks === 2, '大厅恢复后排队的反馈自动补写（履历累计 2 次）')

    // Trust Cache：引擎重启后要约状态从 trust-cache.json 恢复
    const cacheRaw = JSON.parse(await fs.readFile(join(STATE, 'trust-cache.json'), 'utf8'))
    assert(Array.isArray(cacheRaw.offers) && cacheRaw.offers.length >= 2, 'trust-cache.json 持久化了要约（含 offerSecret）')
    dispose()
    dispose = mod.setup(ctx)
    await new Promise((r) => setTimeout(r, 500))
    const restored = JSON.parse((await call('GET', '/ai-roundtable/api/hall/offers')).text())
    assert(restored.offers.length >= 2 && restored.offers.filter((o) => o.status === 'installed').length >= 2, '重启后要约状态从 Trust Cache 恢复，无需重新雇佣')
    hall3.server.close()
  } finally {
    gw2.closeIdleConnections?.()
    gw2.close()
    hall2.server.close()
  }
}

// RFC-002 阶段 D：反向隧道（NAT 节点经大厅 relay 被雇佣，全链路零公网地址）
{
  const { startHall } = await import(new URL('../hall/server.mjs', import.meta.url).href)
  const hall4 = await startHall({ port: 0, dataFile: join(STATE, 'hall-data.json') })
  try {
    const hall4Url = `http://127.0.0.1:${hall4.port}`
    // 隧道模式：不配 publicUrl，节点出站连大厅 relay
    await call('POST', '/ai-roundtable/api/config', {
      hall: { url: hall4Url, publish: true, pollMs: 300 },
      gateway: { enabled: true, tunnel: true, publicUrl: '', acceptPolicy: 'auto' },
    })
    let emp4 = null
    for (let i = 0; i < 40; i++) {
      const l = await (await fetch(`${hall4Url}/employees`)).json()
      emp4 = l.find((e) => e.name === '桩员工' && String(e.gatewayUrl || '').includes('/tunnel/'))
      if (emp4) break
      await new Promise((r) => setTimeout(r, 200))
    }
    assert(emp4 && emp4.gatewayUrl.startsWith(hall4Url), '隧道模式上架的 gatewayUrl 是大厅 relay 地址（无需公网 publicUrl）')
    let snap = null
    for (let i = 0; i < 40; i++) {
      snap = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
      if (snap.hall?.tunnel === 'connected') break
      await new Promise((r) => setTimeout(r, 200))
    }
    assert(snap.hall.tunnel === 'connected' && snap.hall.gatewayUrl.includes('/tunnel/'), '节点侧反向隧道已建立（纯出站连接）')

    // 未知员工走 relay → 503
    const noTun = await fetch(`${hall4Url}/tunnel/emp-nonexistent/a2a`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    assert(noTun.status === 503, '隧道未连接时 relay 返回 503（而非超时挂死）')

    // 雇佣全链路：要约 → auto 接单 → 回执 relay 地址 → 安装（签名卡经隧道验签）
    const hired4 = JSON.parse((await call('POST', '/ai-roundtable/api/hall/hire', { employeeId: emp4.id, slotRole: '隧道测试', maxTasks: 3 })).text())
    assert(hired4.ok, '隧道模式下发起雇佣要约')
    let installed4 = null
    for (let i = 0; i < 60; i++) {
      const s = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
      installed4 = s.providers.find((p) => p.kind === 'a2a' && String(p.baseUrl || '').includes('/tunnel/'))
      if (installed4) break
      await new Promise((r) => setTimeout(r, 200))
    }
    assert(installed4 && installed4.ready === true, '远程员工经隧道地址自动安装')
    assert(installed4.verified === true && /^nd_/.test(installed4.nodeId || ''), '签名卡经隧道 relay 拉取并验签通过')

    // 经 relay 派任务：adapter → 大厅 relay → WS 隧道 → 节点本地网关 → 模型（SSE 流式）
    const cache4 = JSON.parse(await fs.readFile(join(STATE, 'trust-cache.json'), 'utf8'))
    const po4 = cache4.offers.filter((o) => o.status === 'installed').at(-1)
    const acc4 = await (await fetch(`${hall4Url}/offers/${po4.id}?secret=${encodeURIComponent(po4.offerSecret)}`)).json()
    assert(acc4.acceptance?.participantToken && acc4.acceptance.gatewayUrl.includes('/tunnel/'), '接单回执携带 relay 地址与雇佣 token')
    {
      const a2a = await import(new URL('../lib/provider-a2a.js?v=' + Date.now(), import.meta.url).href)
      const env = {
        combinedSignal(outer, ms, msg) {
          const ctrl = new AbortController()
          if (outer) outer.addEventListener('abort', () => ctrl.abort(), { once: true })
          const t = ms ? setTimeout(() => ctrl.abort(new Error(msg || 'timeout')), ms) : null
          return { signal: ctrl.signal, clear: () => clearTimeout(t) }
        },
      }
      const prov4 = { id: 't4', kind: 'a2a', label: '隧道员工', baseUrl: acc4.acceptance.gatewayUrl, apiKey: acc4.acceptance.participantToken }
      let deltas = 0
      const out4 = await a2a.dispatch(env, { id: 't4', name: '隧道员工', providerId: 't4' }, prov4, '经隧道分析这个议题', {
        onDelta: () => deltas++,
        onNote: () => {},
        onThinking: () => {},
        onUsage: () => {},
        signal: undefined,
      })
      assert(out4.includes('桩模型') && deltas > 1, `SSE 流式经隧道 relay 全链路交付（${deltas} 次增量）`)

      // 断线重连：大厅侧踢掉隧道，节点自动重连后 relay 恢复可用
      hall4.tunnels.get(emp4.id)?.conn.close()
      let back = false
      for (let i = 0; i < 40; i++) {
        const s = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
        if (s.hall?.tunnel === 'connected' && hall4.tunnels.has(emp4.id)) { back = true; break }
        await new Promise((r) => setTimeout(r, 300))
      }
      assert(back, '隧道被断开后节点自动重连')
      const out5 = await a2a.dispatch(env, { id: 't4', name: '隧道员工', providerId: 't4' }, prov4, '重连后再派一单', {
        onDelta: () => {},
        onNote: () => {},
        onThinking: () => {},
        onUsage: () => {},
        signal: undefined,
      })
      assert(out5.includes('桩模型'), '重连后 relay 立即可用（雇佣方无感知）')
    }
    // 收尾：关隧道，回到非隧道模式，避免拖慢后续 devteam 块
    await call('POST', '/ai-roundtable/api/config', { gateway: { tunnel: false } })
  } finally {
    hall4.server.close()
  }
}

// 阶段 4：devteam 流程（澄清 → 架构 → 分解 → 波次开发 → 集成验收 + 工件层 + 看板）
{
  // 只留两个本地角色，避免已卸载网关的远程员工拖慢澄清阶段；乙设为 lead 主理人（架构/分解/验收应由他担任）
  await call('POST', '/ai-roundtable/api/config', {
    participants: [
      { id: 'a', name: '甲', providerId: 'dsh', color: '#7c8cff', enabled: true, role: '开发' },
      { id: 'b', name: '乙', providerId: 'dsh', color: '#f0b45c', enabled: true, lead: true, role: '架构师' },
    ],
  })
  const dt = JSON.parse((await call('POST', '/ai-roundtable/api/start', { topic: '写一个演示文件', workflow: 'devteam' })).text())
  assert(dt.ok, 'devteam 流程可以启动')
  let final = null
  for (let i = 0; i < 100; i++) {
    const s = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
    if (s.status === 'done' || s.status === 'error') {
      final = s
      break
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  assert(final && final.status === 'done', `devteam 流程正常结束（实际 ${final?.status}）`)
  assert(final.messages.length === 7, `澄清2 + 架构1 + 分解1 + 开发2 + 验收1 共 7 条发言（实际 ${final.messages.length}）`)
  assert(final.messages.some((m) => m.stage === 'verify'), '集成验收阶段已执行')
  assert(final.messages.find((m) => m.stage === 'architect').speaker === 'b' && final.messages.find((m) => m.stage === 'plan').speaker === 'b' && final.messages.find((m) => m.stage === 'verify').speaker === 'b', 'lead 主理人担任架构/分解/验收（而非默认第一位参与者）')
  assert(final.messages.find((m) => m.stage === 'verify').round === 6, '验收轮次按实际波次递增（澄清1+架构2+分解3+开发4,5 → 验收6），无魔法数字')
  assert(final.board?.tasks?.length === 2 && final.board.tasks.every((t) => t.status === 'done'), '看板两个任务全部完成')
  assert(final.board.tasks.every((t) => (t.artifacts || []).length === 1), '每个任务各交付 1 个工件')
  assert(final.board.tasks[1].status === 'done' && final.messages.findIndex((m) => m.stage === 'develop' && m.speaker === 'a') < final.messages.findIndex((m) => m.stage === 'develop' && m.speaker === 'b'), '依赖波次生效：t1 先于 t2 开发')

  const list = JSON.parse((await call('GET', '/ai-roundtable/api/artifacts')).text())
  assert(list.ok && list.files.some((f) => f.path === 'src/demo.txt'), 'GET /api/artifacts 列出工作区文件')
  const fileRes = JSON.parse((await call('GET', '/ai-roundtable/api/artifact?path=src%2Fdemo.txt')).text())
  assert(fileRes.ok && fileRes.content.includes('这是产出文件'), 'GET /api/artifact 读取工件内容')
  const bad = JSON.parse((await call('GET', '/ai-roundtable/api/artifact?path=..%2Fsecret.txt')).text())
  assert(bad.ok === false, '路径穿越被工件层拒绝')

  const boardRes = JSON.parse((await call('GET', '/ai-roundtable/api/board')).text())
  assert(boardRes.ok && boardRes.board.tasks.length === 2, 'GET /api/board 返回任务看板')
  const acc = JSON.parse((await call('POST', '/ai-roundtable/api/board/task', { id: 't1', acceptance: 'accepted' })).text())
  assert(acc.ok && acc.task.acceptance === 'accepted', '人工验收结论写上看板')

  const dtReport = JSON.parse((await call('GET', '/ai-roundtable/api/export')).text())
  assert(dtReport.markdown.includes('开发任务与产物') && dtReport.markdown.includes('src/demo.txt'), 'Markdown 导出包含任务与产物清单')
}

// 阶段 4b：devteam 依赖图校验、失败传播与验收门禁（REVIEW-v1 P0-2）
{
  // 单元级：parseDevPlan / validateDevPlan 纯函数行为
  const probe = new mod.Engine(null)
  const probeParts = [{ id: 'a' }, { id: 'b', lead: true }]
  const dup = probe.parseDevPlan('[{"id":"t1","deps":[]},{"id":"t1","deps":[]}]', probeParts)
  assert(dup.errors.length > 0 && dup.tasks.every((t) => t.status === 'blocked'), '重复 ID 的任务全部被阻断并报错')
  const selfDep = probe.parseDevPlan('[{"id":"t1","deps":["t1"]}]', probeParts)
  assert(selfDep.errors.length > 0 && selfDep.tasks[0].status === 'blocked' && selfDep.tasks[0].error.includes('依赖自身'), '自依赖被阻断且不静默删除')
  const unknown = probe.parseDevPlan('[{"id":"t1","deps":["ghost"]}]', probeParts)
  assert(unknown.tasks[0].status === 'blocked' && unknown.tasks[0].error.includes('ghost'), '未知依赖被点名阻断')
  const cyc = probe.parseDevPlan('[{"id":"t1","deps":["t3"]},{"id":"t2","deps":["t1"]},{"id":"t3","deps":["t2"]}]', probeParts)
  assert(cyc.tasks.every((t) => t.status === 'blocked') && cyc.tasks[0].error.includes('环路'), '依赖环路被识别并阻断')
  const good = probe.parseDevPlan('[{"id":"t1","deps":[]},{"id":"t2","deps":["t1"]}]', probeParts)
  assert(good.errors.length === 0 && good.tasks.every((t) => t.status === 'pending'), '合法 DAG 不受影响')

  // 集成一：环路计划在执行前被阻断，不静默进入波次循环
  PLAN_OVERRIDE = '[{"id":"t1","title":"甲环","deps":["t2"],"assignee":"a"},{"id":"t2","title":"乙环","deps":["t1"],"assignee":"b"}]'
  assert(JSON.parse((await call('POST', '/ai-roundtable/api/start', { topic: '环路依赖测试', workflow: 'devteam' })).text()).ok, '环路场景 devteam 可以启动')
  const cycFinal = await waitFinished()
  assert(cycFinal && cycFinal.status === 'done', `环路场景流程收尾（实际 ${cycFinal?.status}）`)
  assert(cycFinal.board.tasks.every((t) => t.status === 'blocked' && t.error.includes('环路')), '环路任务全部 blocked 且注明原因')
  assert(!cycFinal.messages.some((m) => m.stage === 'develop'), '环路计划不产生任何开发派发')
  assert(cycFinal.messages.some((m) => m.stage === 'verify'), '环路场景仍执行集成验收（审查既有产出）')
  assert((cycFinal.board.incomplete || []).length === 2, '终态对账记录未完成任务')
  const cycAcc = await call('POST', '/ai-roundtable/api/board/task', { id: 't1', acceptance: 'accepted' })
  assert(cycAcc.statusCode === 409 && !JSON.parse(cycAcc.text()).ok, '未完成任务验收被 409 门禁拦截')

  // 集成二：未知依赖点名阻断
  PLAN_OVERRIDE = '[{"id":"t1","title":"缺依赖","deps":["ghost"],"assignee":"a"}]'
  assert(JSON.parse((await call('POST', '/ai-roundtable/api/start', { topic: '未知依赖测试', workflow: 'devteam' })).text()).ok, '未知依赖场景可以启动')
  const unkFinal = await waitFinished()
  assert(unkFinal?.board?.tasks?.[0]?.status === 'blocked' && unkFinal.board.tasks[0].error.includes('ghost'), '未知依赖任务被阻断并点名')

  // 集成三：失败传播 + 终态对账 + 导出不报假成功
  PLAN_OVERRIDE = null
  FAIL_DEVELOP.add('t1')
  assert(JSON.parse((await call('POST', '/ai-roundtable/api/start', { topic: '失败传播测试', workflow: 'devteam' })).text()).ok, '失败场景可以启动')
  const failFinal = await waitFinished()
  FAIL_DEVELOP.clear()
  assert(failFinal?.board?.tasks?.[0]?.status === 'failed', '失败任务落为 failed')
  assert(failFinal?.board?.tasks?.[1]?.status === 'blocked' && failFinal.board.tasks[1].blockedBy?.includes('t1'), '下游任务被传播阻断并记录 blockedBy')
  assert((failFinal.board.incomplete || []).length === 2, '终态对账覆盖 failed 与 blocked')
  assert(failFinal.stage?.includes('未达成'), `阶段标识暴露未达成（实际：${failFinal.stage}）`)
  const failAcc1 = await call('POST', '/ai-roundtable/api/board/task', { id: 't1', acceptance: 'accepted' })
  const failAcc2 = await call('POST', '/ai-roundtable/api/board/task', { id: 't2', acceptance: 'accepted' })
  assert(failAcc1.statusCode === 409 && failAcc2.statusCode === 409, 'failed / blocked 任务验收均被 409 拦截')
  const failReport = JSON.parse((await call('GET', '/ai-roundtable/api/export')).text())
  assert(failReport.markdown.includes('终态对账') && failReport.markdown.includes('未整体交付'), 'Markdown 导出明确标注未交付，不报假成功')
}

// 阶段 5：Agent Card 严格验证开关（REVIEW-v1 P1-2）
{
  const probe = new mod.Engine(null)
  const freshCfg = (mode) => ({ providers: [], participants: [], trust: { mode } })
  const po1 = { employeeId: 'emp-1', employee: { name: '测试员工' } }
  const offer = { acceptance: { gatewayUrl: 'http://127.0.0.1:9/gateway', participantToken: 'tok-1' } }

  // 兼容模式：未签名（verified:false）允许安装，但不标可信，且验证轨迹完整
  probe.cfg = freshCfg('compatibility')
  probe.verifyRemoteCard = async () => ({ ok: true, verified: false, warning: 'Agent Card 未签名（旧版本）' })
  assert((await probe.installHiredEmployee(po1, offer)) === true, '兼容模式允许安装未验证员工')
  const provCompat = probe.cfg.providers[0]
  assert(provCompat.verified === false && provCompat.verifyMode === 'compatibility' && /未签名/.test(provCompat.verifyWarning || '') && typeof provCompat.verifiedAt === 'number', '验证轨迹随 provider 持久化（模式/结果/原因/时间）')
  assert(provCompat.enabled === true && !provCompat.trustDisabled, '兼容模式安装后启用且不标可信')

  // 严格模式：未签名拒绝安装，不静默降级
  probe.cfg = freshCfg('strict')
  assert((await probe.installHiredEmployee(po1, offer)) === false && probe.cfg.providers.length === 0, '严格模式拒绝安装未验证员工（不静默降级）')

  // 验证失败（篡改/签名无效）：两种模式都拒绝
  probe.cfg = freshCfg('compatibility')
  probe.verifyRemoteCard = async () => ({ ok: false, reason: '签名校验失败（卡片被篡改）' })
  assert((await probe.installHiredEmployee(po1, offer)) === false && probe.cfg.providers.length === 0, '验证失败在兼容模式同样拒绝安装')

  // 严格模式 + 有效签名：可信安装
  probe.cfg = freshCfg('strict')
  probe.verifyRemoteCard = async () => ({ ok: true, verified: true, nodeId: 'nd_' + 'a'.repeat(24) })
  assert((await probe.installHiredEmployee(po1, offer)) === true, '严格模式安装已验证员工')
  const provStrict = probe.cfg.providers[0]
  assert(provStrict.verified === true && provStrict.verifyMode === 'strict' && provStrict.nodeId === 'nd_' + 'a'.repeat(24), '可信安装记录验证轨迹')

  // 模式切换：compatibility → strict 停用存量未验证接入；切回不自动恢复
  probe.verifyRemoteCard = async () => ({ ok: true, verified: false, warning: '未签名' })
  probe.cfg.trust.mode = 'compatibility'
  await probe.installHiredEmployee({ employeeId: 'emp-2', employee: { name: '老员工' } }, offer)
  probe.cfg.trust.mode = 'strict'
  const disabled = probe.enforceTrustMode()
  const stale = probe.cfg.providers.find((p) => p.id === 'hall-emp-2')
  assert(disabled.length === 1 && stale.enabled === false && stale.trustDisabled === true, '切到严格模式停用存量未验证接入')
  assert(probe.cfg.providers.find((p) => p.id === 'hall-emp-1').enabled === true, '已验证接入不受模式收紧影响')
  probe.cfg.trust.mode = 'compatibility'
  assert(probe.enforceTrustMode().length === 0 && stale.enabled === false, '切回兼容模式不自动恢复（人工决定）')

  // providerReady 严格门禁：同样配置下，strict 让未验证 a2a 不就绪
  probe.providers = { a2a: { ready: () => true } }
  stale.enabled = true
  probe.cfg.trust.mode = 'compatibility'
  assert(probe.providerReady(null, stale) === true, '兼容模式未验证接入可就绪')
  probe.cfg.trust.mode = 'strict'
  assert(probe.providerReady(null, stale) === false, '严格模式未验证接入不就绪（start 会报未配好）')
  assert(probe.providerReady(null, probe.cfg.providers.find((p) => p.id === 'hall-emp-1')) === true, '严格模式已验证接入正常就绪')

  // API 通道：trust.mode 经 /api/config 保存并在 state 中可见
  const trustRes = JSON.parse((await call('POST', '/ai-roundtable/api/config', { trust: { mode: 'strict' } })).text())
  assert(trustRes.ok, 'POST /api/config 接受 trust.mode')
  const trustState = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
  assert(trustState.trust?.mode === 'strict', 'state 暴露当前验证模式')
  await call('POST', '/ai-roundtable/api/config', { trust: { mode: 'compatibility' } })
}

// 阶段 6：隧道并发治理（REVIEW-v1 P1-4）
{
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const waitFor = async (fn, ms = 3000) => {
    for (let i = 0; i < ms / 50; i++) {
      if (fn()) return true
      await sleep(50)
    }
    return false
  }
  const wsm = await import(new URL(`../hall/ws.mjs?v=${Date.now()}`, import.meta.url).href)
  const tcm = await import(new URL(`../lib/tunnel-client.js?v=${Date.now()}`, import.meta.url).href)

  // 迷你 relay：upgrade 后保存连接，按 id 收集节点回包
  const replies = new Map()
  let relayConn = null
  const mini = createServer((req, res) => {
    res.writeHead(404)
    res.end()
  })
  mini.on('upgrade', (req, socket) => {
    relayConn = wsm.acceptWebSocket(req, socket)
    relayConn?.on('message', (text) => {
      try {
        const m = JSON.parse(text)
        if (m && m.id) {
          if (!replies.has(m.id)) replies.set(m.id, [])
          replies.get(m.id).push(m)
        }
      } catch {
        /* ignore */
      }
    })
  })
  await new Promise((r) => mini.listen(0, '127.0.0.1', r))
  const miniPort = mini.address().port

  // 可控 handler：记录并发峰值，每个请求等人工放行
  let running = 0
  let maxSeen = 0
  let started = 0
  const gates = new Map()
  const handler = (req, res) => {
    started++
    running++
    maxSeen = Math.max(maxSeen, running)
    return new Promise((resolve) => {
      gates.set(req.url, () => {
        running--
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
        resolve()
      })
    })
  }
  const client = tcm.startTunnelClient({
    url: `ws://127.0.0.1:${miniPort}/tunnel/connect`,
    handler,
    onState: () => {},
    maxInflight: 2,
    maxQueue: 1,
    queueTimeoutMs: 400,
  })
  assert(await waitFor(() => relayConn), '隧道客户端连上迷你 relay')
  const sendReq = (id) => relayConn.sendJson({ type: 'req', id, method: 'POST', path: `/ai-roundtable/gateway/a2a?n=${id}`, headers: {}, body: '' })
  const statusOf = (id) => (replies.get(id) || []).find((m) => m.type === 'res-start')?.status
  const bodyOf = (id) => {
    const end = (replies.get(id) || []).find((m) => m.type === 'res-end')
    return end?.data ? Buffer.from(end.data, 'base64').toString('utf8') : ''
  }

  sendReq('r1')
  sendReq('r2')
  assert(await waitFor(() => started === 2), '两个请求并发执行')
  sendReq('r3') // 进入队列（maxQueue=1）
  sendReq('r4') // 队列已满 → 立即背压
  assert(await waitFor(() => statusOf('r4') === 503 && bodyOf('r4').includes('队列已满')), '队列已满立即 503 快速失败（不挂起）')
  assert(started === 2 && maxSeen === 2, '并发上限生效：第 3、4 个请求没有开始执行')
  assert(await waitFor(() => statusOf('r3') === 503 && bodyOf('r3').includes('排队超时'), 1500), '排队超时同样 503 快速失败')

  gates.get('/ai-roundtable/gateway/a2a?n=r1')()
  assert(await waitFor(() => statusOf('r1') === 200), '放行后正常交付响应')
  sendReq('r5')
  assert(await waitFor(() => started === 3), '执行位释放后新请求立即可跑')
  sendReq('r6') // 排队中
  client.stop() // 关闭清理：排队项丢弃、不再派发
  gates.get('/ai-roundtable/gateway/a2a?n=r2')()
  gates.get('/ai-roundtable/gateway/a2a?n=r5')()
  await sleep(200)
  assert(started === 3, 'stop 清空排队：r6 从未执行')
  mini.close()

  // relay 侧待响应上限（真实大厅 + 哑节点）
  const hallCapMod = await import(new URL(`../hall/server.mjs?v=${Date.now()}`, import.meta.url).href)
  const cap = await hallCapMod.startHall({ port: 0, dataFile: join(STATE, 'hall-cap.json'), tunnelMaxPending: 2 })
  const capUrl = `http://127.0.0.1:${cap.port}`
  const pub = await (await fetch(`${capUrl}/employees`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'emp-cap', name: '容量测试', gatewayUrl: 'http://x' }) })).json()
  assert(pub.ok && pub.secret, '容量测试员工已上架')
  const wsCap = new WebSocket(`${capUrl.replace('http', 'ws')}/tunnel/connect?employeeId=emp-cap&secret=${encodeURIComponent(pub.secret)}`)
  await new Promise((res2, rej) => {
    wsCap.onopen = res2
    wsCap.onerror = rej
  })
  assert(await waitFor(() => cap.tunnels.has('emp-cap')), '哑节点隧道已登记')
  const mk = () => fetch(`${capUrl}/tunnel/emp-cap/a2a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  const p1 = mk()
  const p2 = mk()
  assert(await waitFor(() => cap.tunnels.get('emp-cap')?.pending.size === 2), '两个请求挂起在 relay')
  const r3 = await (await mk()).status
  const r4 = await (await mk()).status
  assert(r3 === 429 && r4 === 429, 'relay 待响应超限返回 429 快速失败（不静默积压）')
  wsCap.close()
  const r1s = (await p1).status
  const r2s = (await p2).status
  assert(r1s === 502 && r2s === 502, '隧道断开时挂起请求兜底 502（不悬挂）')
  cap.server.close()
}

// 阶段 7：运行中任务中断与断点续跑（REVIEW-v1 P0-3）
{
  const sessionFile = join(STATE, 'session.json')
  const boardFile = join(STATE, 'artifacts', 'board.json')
  const restartEngine = async () => {
    dispose()
    dispose = mod.setup(ctx)
    await new Promise((r) => setTimeout(r, 250))
  }
  const poisonSession = async (stage) => {
    const raw = JSON.parse(await fs.readFile(sessionFile, 'utf8'))
    raw.status = 'running' // 模拟进程在研讨中途被杀
    raw.stage = stage
    await fs.writeFile(sessionFile, JSON.stringify(raw, null, 2), 'utf8')
  }

  // A) devteam：中断时 doing 的任务重置为 pending 重跑，已完成阶段不重跑
  await call('POST', '/ai-roundtable/api/start', { topic: '续跑测试项目', workflow: 'devteam' })
  const dtDone = await waitFinished()
  assert(dtDone?.status === 'done' && dtDone.board.tasks.every((t) => t.status === 'done'), '先跑完一场 devteam 作为断点基线')
  await poisonSession('开发 · 第 1 波')
  const boardRaw = JSON.parse(await fs.readFile(boardFile, 'utf8'))
  boardRaw.tasks[1].status = 'doing' // 模拟 t2 正在开发时进程被杀
  await fs.writeFile(boardFile, JSON.stringify(boardRaw, null, 2), 'utf8')
  await restartEngine()
  const st1 = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
  assert(st1.status === 'interrupted' && st1.interrupted?.stage === '开发 · 第 1 波' && st1.interrupted?.workflow === 'devteam', '重启后 running 残留被显式标记为 interrupted（不再静默落回 idle）')
  const msgCountBefore = st1.messages.length
  const rv = JSON.parse((await call('POST', '/ai-roundtable/api/resume', {})).text())
  assert(rv.ok && rv.resumedFrom?.stage === '开发 · 第 1 波', `断点续跑可以启动（实际返回：${JSON.stringify(rv)}）`)
  const dtResumed = await waitFinished()
  assert(dtResumed?.status === 'done', 'devteam 续跑完成')
  assert(!dtResumed.messages.slice(msgCountBefore).some((m) => ['clarify', 'architect', 'plan'].includes(m.stage)), '澄清/架构/分解阶段未重跑')
  assert(dtResumed.messages.slice(msgCountBefore).filter((m) => m.stage === 'develop').length === 1, '只有中断的 t2 重跑开发')
  assert(dtResumed.board.tasks.every((t) => t.status === 'done'), '续跑后看板全部完成')

  // B) council：提案+质疑保留，辩论/综合/共识重跑
  await call('POST', '/ai-roundtable/api/start', { topic: '续跑测试议题', workflow: 'council', rounds: 1 })
  const cDone = await waitFinished()
  assert(cDone?.status === 'done', '先跑完一场 council 作为断点基线')
  const proposalCount = cDone.messages.filter((m) => m.stage === 'proposal').length
  await poisonSession('集中辩论 · 第 1 轮')
  await restartEngine()
  const st2 = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
  assert(st2.status === 'interrupted', 'council 中断同样被标记')
  assert(JSON.parse((await call('POST', '/ai-roundtable/api/resume', {})).text()).ok, 'council 断点续跑可以启动')
  const cResumed = await waitFinished()
  assert(cResumed?.status === 'done', 'council 续跑完成')
  assert(cResumed.messages.filter((m) => m.stage === 'proposal').length === proposalCount, '独立提案未重跑（保留中断前结果）')
  assert(cResumed.messages.slice(st2.messages.length).some((m) => m.stage === 'consensus'), '共识阶段在续跑中重新执行')

  // C) 没有断点时 resume 明确报错
  const noResume = JSON.parse((await call('POST', '/ai-roundtable/api/resume', {})).text())
  assert(noResume.ok === false && /没有可续跑/.test(noResume.message || ''), '无断点时 resume 明确报错')

  // D) 参与者配置漂移 → 拒绝续跑并说明原因（诚实失败）
  await poisonSession('集中辩论 · 第 1 轮')
  await restartEngine()
  await call('POST', '/ai-roundtable/api/config', {
    participants: [{ id: 'b', name: '乙', providerId: 'dsh', color: '#f0b45c', enabled: true, lead: true, role: '架构师' }],
  })
  const drift = JSON.parse((await call('POST', '/ai-roundtable/api/resume', {})).text())
  assert(drift.ok === false && /不一致/.test(drift.message || ''), '参与者配置漂移时拒绝续跑并说明原因')
  const stDrift = JSON.parse((await call('GET', '/ai-roundtable/api/state')).text())
  assert(stDrift.status === 'interrupted', '续跑失败后状态保持「已中断」（可修好配置再续）')
  // 恢复参与者配置，确认可以续跑成功
  await call('POST', '/ai-roundtable/api/config', {
    participants: [
      { id: 'a', name: '甲', providerId: 'dsh', color: '#7c8cff', enabled: true, role: '开发' },
      { id: 'b', name: '乙', providerId: 'dsh', color: '#f0b45c', enabled: true, lead: true, role: '架构师' },
    ],
  })
  assert(JSON.parse((await call('POST', '/ai-roundtable/api/resume', {})).text()).ok, '配置恢复后续跑成功')
  assert((await waitFinished())?.status === 'done', '漂移恢复后的续跑正常完成')
}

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
